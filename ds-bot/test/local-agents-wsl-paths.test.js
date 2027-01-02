import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { cleanLocalTarget, isRemoteLocalTarget, isUncPath } from '../src/host/local-targets.js'
import { folderNameOk, install as installFolders } from '../src/host/folders.js'
import { createProbeRunner } from '../src/host/events/probes.js'
import { install as installExtraFolders } from '../src/host/extra-folders.js'
import { install as installWorkspacePanel } from '../src/host/workspace-panel.js'
import {
  WSL_RESOLVE_DIR_SCRIPT,
  clearWslDistroDriveMounts,
  formatCanonicalWslUnc,
  isPosixAbsolutePath,
  isPseudoLinuxPath,
  isWslHomeShortcut,
  isWslUncPath,
  looksLikeWslUncPath,
  normalizeWslDirInput,
  parseWslUncPath,
  setWslDistroDriveMounts,
  toGuestPath,
  toHostPath,
  withinCanonicalPath,
} from '../src/host/local-agents/wsl-paths.js'
import { fakeContext } from './fake-ctx.js'
import { UBUNTU_OPENCODE_ROUTE } from './fixtures/wsl-agents/samples.js'

test('Markdown local-targets keeps UNC and remote path defenses intact', () => {
  for (const blocked of [
    '\\\\wsl.localhost\\Ubuntu\\home\\user\\file.txt',
    '\\\\wsl$\\Ubuntu\\home\\user\\file.txt',
    '\\\\evil-server\\share\\file.txt',
    'file://evil-server/share/file.txt',
    '\\\\?\\C:\\Windows\\System32',
  ]) {
    assert.equal(isUncPath(blocked), true, `isUncPath blocks ${blocked}`)
    assert.equal(isRemoteLocalTarget(blocked), true, `isRemoteLocalTarget blocks ${blocked}`)
    assert.throws(() => cleanLocalTarget(blocked), /Unsupported file scheme/)
  }
})

test('parseWslUncPath and withinCanonicalPath unify wsl$/wsl.localhost while keeping Linux subpaths case-sensitive', () => {
  const legacy = parseWslUncPath('\\\\wsl$\\Ubuntu\\home\\user\\App')
  const modern = parseWslUncPath('\\\\wsl.localhost\\Ubuntu\\home\\user\\App')
  const lower = parseWslUncPath('\\\\wsl.localhost\\Ubuntu\\home\\user\\app')

  assert.deepEqual(legacy, modern)
  assert.equal(legacy.distribution, 'Ubuntu')
  assert.equal(legacy.guestPath, '/home/user/App')
  assert.equal(legacy.canonicalUnc, '\\\\wsl.localhost\\Ubuntu\\home\\user\\App')
  assert.equal(isWslUncPath('\\\\wsl$\\Ubuntu\\home\\user'), true)
  assert.equal(isWslUncPath('\\\\server\\share\\dir'), false)
  assert.equal(formatCanonicalWslUnc('Ubuntu', '/home/user/App'), '\\\\wsl.localhost\\Ubuntu\\home\\user\\App')

  // Distro prefix is case-insensitive, Linux subpaths are strictly case-sensitive.
  assert.equal(
    withinCanonicalPath('\\\\wsl.localhost\\Ubuntu\\home\\user\\App\\sub', '\\\\wsl$\\ubuntu\\home\\user\\App', 'win32'),
    true,
  )
  assert.equal(
    withinCanonicalPath('\\\\wsl.localhost\\Ubuntu\\home\\user\\app\\sub', '\\\\wsl.localhost\\Ubuntu\\home\\user\\App', 'win32'),
    false,
  )
  assert.notEqual(modern.canonicalUnc, lower.canonicalUnc)
})

test('toGuestPath and toHostPath reject stopped distros without calling wsl.exe and convert safely when running', async () => {
  let execCalls = 0
  const execWsl = async (_exe, args) => {
    execCalls += 1
    if (args.includes('-u')) {
      return { ok: true, stdout: Buffer.from('/mnt/h/Code/foo\n'), stderr: Buffer.alloc(0) }
    }
    if (args.includes('-w')) {
      return { ok: true, stdout: Buffer.from('\\\\wsl.localhost\\Ubuntu\\home\\user\\proj\n'), stderr: Buffer.alloc(0) }
    }
    return { ok: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }
  }

  // Stopped distro fails closed before invoking execWsl.
  await assert.rejects(
    () => toGuestPath('H:\\Code\\foo', 'Ubuntu-Recovery', {
      platform: 'win32',
      wslExe: 'C:\\Windows\\System32\\wsl.exe',
      execWsl,
      isDistroRunning: async () => false,
    }),
    /not running/i,
  )
  assert.equal(execCalls, 0)

  const guest = await toGuestPath('H:\\Code\\foo', 'Ubuntu', {
    platform: 'win32',
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    execWsl,
    isDistroRunning: async () => true,
  })
  assert.equal(guest, '/mnt/h/Code/foo')

  const host = await toHostPath('/home/user/proj', 'Ubuntu', {
    platform: 'win32',
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    execWsl,
    isDistroRunning: async () => true,
  })
  assert.equal(host, '\\\\wsl.localhost\\Ubuntu\\home\\user\\proj')

  // Pseudo-filesystems fail closed to undefined in toHostPath.
  for (const pseudo of ['/proc', '/proc/self/environ', '/sys/kernel', '/dev/shm']) {
    assert.equal(isPseudoLinuxPath(pseudo), true)
    const mapped = await toHostPath(pseudo, 'Ubuntu', {
      platform: 'win32',
      wslExe: 'C:\\Windows\\System32\\wsl.exe',
      execWsl,
      isDistroRunning: async () => true,
    })
    assert.equal(mapped, undefined)
  }
})

test('normalizeWslDirInput rejects POSIX outside WSL, cross-distro UNC, drive-relative, device, remote UNC, and pseudo-fs paths', async () => {
  const baseOpts = {
    platform: 'win32',
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    isDistroRunning: async () => true,
  }

  assert.equal(isPosixAbsolutePath('/home/user'), true)
  assert.equal(isWslHomeShortcut('~/proj'), true)

  // Non-WSL context must never interpret POSIX absolute paths.
  await assert.rejects(() => normalizeWslDirInput('/home/user/proj', baseOpts), /Windows folder path/i)

  // Cross-distro UNC rejected.
  await assert.rejects(
    () => normalizeWslDirInput('\\\\wsl.localhost\\Debian\\home\\user', { ...baseOpts, distribution: 'Ubuntu' }),
    /belongs to WSL distribution/i,
  )

  // Unsafe inputs: device path, drive-relative, remote SMB UNC, control chars.
  for (const bad of ['\\\\?\\C:\\Windows', '\\\\.\\PhysicalDrive0', 'C:relative\\foo', '\\\\evil-host\\share\\dir', 'H:\\bad\x00dir']) {
    await assert.rejects(
      () => normalizeWslDirInput(bad, { ...baseOpts, distribution: 'Ubuntu' }),
      Error,
      `rejects unsafe path ${JSON.stringify(bad)}`,
    )
  }

  // Linux symlink resolving to /mnt/h/Code/foo maps back to real Windows drive path with round-trip verification.
  const execMount = async (_exe, args) => {
    if (args.includes('-u')) {
      return { ok: true, stdout: Buffer.from('/mnt/h/Code/foo\n'), stderr: Buffer.alloc(0) }
    }
    return { ok: true, stdout: Buffer.from('/mnt/h/Code/foo\0H:\\Code\\foo\0'), stderr: Buffer.alloc(0) }
  }
  const canonicalMount = await normalizeWslDirInput('/home/user/link-to-h', {
    ...baseOpts,
    distribution: 'Ubuntu',
    execWsl: execMount,
    hostRealpath: async p => p,
    hostStat: async () => ({ isDirectory: () => true }),
  })
  assert.equal(canonicalMount, 'H:\\Code\\foo')
  assert.equal(await normalizeWslDirInput('/mnt/d', {
    ...baseOpts,
    distribution: 'Ubuntu',
    execWsl: async (_, args) => ({ ok: true, stdout: args.includes('-u') ? '/mnt/d/\n' : '/mnt/d\0D:\\\0' }),
    hostRealpath: async p => p,
    hostStat: async () => ({ isDirectory: () => true }),
  }), 'D:\\')

  // Control characters and invalid segment names remain rejected by folderNameOk.
  assert.equal(folderNameOk('bad\x00name', 'win32'), false)
  assert.equal(folderNameOk('..', 'win32'), false)
  assert.equal(folderNameOk('proj', 'win32'), true)
})

test('looksLikeWslUncPath and withinCanonicalPath fail closed on excluded, dot-traversal, device-prefixed, and trailing-dot WSL UNC forms', () => {
  const lexicalHits = [
    '\\\\wsl.localhost\\Ubuntu\\home\\user',
    '\\\\wsl$\\Ubuntu\\home\\user',
    '\\\\wsl.localhost\\docker-desktop\\tmp',
    '\\\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\Public\\.dsh\\.',
    '\\\\?\\UNC\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\Public\\.dsh',
    '\\\\.\\UNC\\wsl$\\Ubuntu\\tmp',
    '\\\\wsl.localhost.\\Ubuntu\\home\\user',
    '//wsl.localhost/Ubuntu/home/user',
    '//wsl$/Ubuntu/tmp',
  ]
  for (const sample of lexicalHits) {
    assert.equal(looksLikeWslUncPath(sample), true, `looksLikeWslUncPath matches ${sample}`)
  }

  for (const nonWsl of ['', 'H:\\project', '/home/user', '\\\\other-server\\share\\dir', 'C:\\Users\\Public\\proj']) {
    assert.equal(looksLikeWslUncPath(nonWsl), false, `looksLikeWslUncPath ignores ${nonWsl}`)
  }

  // Excluded distros, dot segments, device-prefixed UNC, and trailing-dot host must fail closed.
  const invalidWslUncs = [
    '\\\\wsl.localhost\\docker-desktop\\tmp',
    '\\\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\Public\\.dsh\\.',
    '\\\\wsl.localhost\\Ubuntu\\home\\..\\etc',
    '\\\\?\\UNC\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\Public\\.dsh',
    '\\\\.\\UNC\\wsl$\\Ubuntu\\tmp',
    '\\\\wsl.localhost.\\Ubuntu\\home\\user',
  ]
  for (const bad of invalidWslUncs) {
    assert.equal(parseWslUncPath(bad), null, `parseWslUncPath rejects ${bad}`)
    assert.equal(withinCanonicalPath(bad, '\\\\wsl.localhost\\Ubuntu\\home', 'win32'), false)
    assert.equal(withinCanonicalPath('\\\\wsl.localhost\\Ubuntu\\home\\user', bad, 'win32'), false)
  }
})

test('folders.js and workspace-panel.js fail closed on malformed, excluded, stopped, and device-prefixed WSL UNC paths without bypassing guarded()', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsb-wsl-folders-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const dshHome = join(tmp, 'dsh-data')
  const teamDir = join(tmp, 'workspace')
  const botHome = join(dshHome, 'bot')

  const runningChecks = []
  const normalizeCalls = []
  const workspaceRegistry = {
    get: () => ({ path: teamDir }),
    list: () => [{ title: 'Team', path: teamDir }],
  }
  const ctx = fakeContext({ services: { workspaceRegistry } })
  ctx.workspaceRegistry = workspaceRegistry
  const rt = {
    ctx,
    config: { workspace: teamDir },
    dshHome,
    home: botHome,
    state: {
      workspaceId: 'ws-1',
      bots: {
        b1: {
          id: 'b1',
          name: 'Bot1',
          workDir: '\\\\wsl.localhost\\Ubuntu-Recovery\\home\\user',
          extraDirs: [
            '\\\\wsl.localhost\\docker-desktop\\tmp',
            '\\\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\Public\\.dsh\\.',
            '\\\\?\\UNC\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\Public\\.dsh',
          ],
        },
      },
      rooms: {},
    },
    botOf: id => rt.state.bots[id],
    roomOf: id => rt.state.rooms[id],
    selfOf: id => (id === 'b1' ? 'b1' : undefined),
    extraDirsOf: ({ botId } = {}) => rt.state.bots[botId]?.extraDirs ?? [],
    load: async () => {},
    save: async () => {},
    isWslDistroRunning: async (distro) => {
      runningChecks.push(distro)
      return distro.toLowerCase() === 'ubuntu'
    },
    listRunningWslDistros: async () => ({ ok: true, distributions: [{ name: 'Ubuntu' }] }),
    normalizeWslDirInput: async (raw, opts) => {
      normalizeCalls.push({ raw, opts })
      return normalizeWslDirInput(raw, {
        platform: 'win32',
        wslExe: 'C:\\Windows\\System32\\wsl.exe',
        isDistroRunning: async d => d.toLowerCase() === 'ubuntu',
        execWsl: async () => ({ ok: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }),
        ...opts,
      })
    },
  }
  installFolders(rt)

  const blockedPaths = [
    '\\\\wsl.localhost\\docker-desktop\\tmp',
    '\\\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\Public\\.dsh\\.',
    '\\\\?\\UNC\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\Public\\.dsh',
    '\\\\.\\UNC\\wsl$\\Ubuntu\\tmp',
    '\\\\wsl.localhost.\\Ubuntu\\home\\user',
    '\\\\wsl.localhost\\Ubuntu-Recovery\\home\\user',
  ]

  for (const bad of blockedPaths) {
    assert.equal(await rt.isFolder(bad), false, `isFolder rejects ${bad}`)
    await assert.rejects(() => rt.cleanWorkDir(bad), Error, `cleanWorkDir rejects ${bad}`)
    await assert.rejects(() => rt.setTeamWorkspace(bad), /Team workspace must be a local folder/i, `setTeamWorkspace rejects ${bad}`)
    await assert.rejects(() => rt.folderEndpoint('folder-list', { path: bad }), Error, `listHostFolders rejects ${bad}`)
    await assert.rejects(() => rt.folderEndpoint('folder-mkdir', { path: bad, name: 'sub' }), Error, `createHostFolder rejects ${bad}`)
  }

  // setTeamWorkspace also rejects a syntactically valid WSL UNC path.
  await assert.rejects(
    () => rt.setTeamWorkspace('\\\\wsl.localhost\\Ubuntu\\home\\user'),
    /Team workspace must be a local folder/i,
  )

  // createHostFolder resolves WSL UNC via normalizeWslDirInput before guarded(), blocking DSH data dir writes.
  rt.normalizeWslDirInput = async () => dshHome
  await assert.rejects(
    () => rt.folderEndpoint('folder-mkdir', { path: '\\\\wsl.localhost\\Ubuntu\\mnt\\c\\dsh-data', name: 'evil' }),
    process.platform === 'win32' ? /holds DeepSeek Harness data/i : /WSL folder paths are only supported on Windows/i,
  )

  // folderEndpoint('folders') omits stopped, excluded, dot-traversal, and device-prefixed WSL UNC entries.
  const listed = await rt.folderEndpoint('folders', {})
  assert.deepEqual(listed.folders, [])

  // workspace-panel.js fails closed on stopped, excluded, dot-traversal, and device-prefixed WSL UNC paths.
  installWorkspacePanel(rt)
  for (const badRoot of blockedPaths) {
    rt.state.bots.b1.workDir = badRoot
    const res = await rt.workspaceEndpoint('list', { sessionId: 'b1', path: '' })
    assert.equal(res.missing, true, `workspace-panel treats blocked root as missing: ${badRoot}`)
    assert.deepEqual(res.entries, [])
    // Extra roots with blocked WSL UNC paths are filtered out rather than exposed.
    assert.equal(res.roots.some(r => looksLikeWslUncPath(r.path)), false)
  }
})

test('extra-folders sectionFor maps custom automount.root and forward-slash Windows drive paths for WSL local agents', () => {
  const registeredSections = []
  const ctx = fakeContext()
  ctx.systemPrompt = {
    section: (def) => { registeredSections.push(def); return () => {} },
  }
  ctx.effect = (fn) => { fn() }

  const rt = {
    ctx,
    state: {
      bots: {
        b1: {
          id: 'b1',
          model: `${UBUNTU_OPENCODE_ROUTE}/default`,
          extraDirs: [
            'C:/repo/lib',
            'C:\\repo\\sub',
            'D:/fallback/path',
            '\\\\wsl.localhost\\Ubuntu\\home\\user\\docs',
          ],
        },
      },
      rooms: {},
    },
    botOf: id => rt.state.bots[id],
    roomOf: id => rt.state.rooms[id],
    selfOf: id => (id === 'b1' ? 'b1' : undefined),
    engineOfBot: () => UBUNTU_OPENCODE_ROUTE,
    localAgentCapability: () => ({ route: UBUNTU_OPENCODE_ROUTE, engineKind: 'acp' }),
    wslInventory: {
      driveMountOf: (distro, letter) => (distro === 'Ubuntu' && letter === 'c' ? '/c' : undefined),
    },
  }
  installExtraFolders(rt)
  assert.equal(registeredSections.length, 1)
  const text = registeredSections[0].text({ agent: { id: 'b1' } })
  assert.match(text, /- \/c\/repo\/lib\b/)
  assert.match(text, /- \/c\/repo\/sub\b/)
  assert.match(text, /- \/mnt\/d\/fallback\/path\b/)
  assert.match(text, /- \/home\/user\/docs\b/)
})

test('normalizeWslDirInput rejects /, /mnt, and winMounts ancestor directories while withinCanonicalPath blocks cross-boundary WSL/drive escapes', async () => {
  const mkExec = (realGuest, rawWin) => async () => ({
    ok: true,
    stdout: Buffer.from(`${realGuest}\0${rawWin}\0`),
    stderr: Buffer.alloc(0),
  })
  const baseOpts = {
    distribution: 'Ubuntu',
    platform: 'win32',
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    isDistroRunning: async () => true,
  }

  // Distribution root `/` and `/mnt` must never be accepted as working folders.
  await assert.rejects(
    () => normalizeWslDirInput('/', { ...baseOpts, execWsl: mkExec('/', '\\\\wsl.localhost\\Ubuntu') }),
    Error,
  )
  await assert.rejects(
    () => normalizeWslDirInput('/mnt', { ...baseOpts, execWsl: mkExec('/mnt', '\\\\wsl.localhost\\Ubuntu\\mnt') }),
    Error,
  )
  const alias = '\\\\wsl.localhost\\Ubuntu\\custom'
  await assert.rejects(() => normalizeWslDirInput('D:\\link', {
    ...baseOpts,
    hostRealpath: async () => alias,
    execWsl: mkExec('/custom', `${alias}\0/custom/c`),
  }), /mount container/)
  await assert.rejects(() => normalizeWslDirInput('/my files', {
    ...baseOpts,
    execWsl: mkExec('/my files', `${alias}\0/my\\040files/c`),
  }), /mount container/)
  // Any ancestor of a custom Windows mount (`winMounts`) must also be rejected.
  await assert.rejects(
    () => normalizeWslDirInput('/custom', {
      ...baseOpts,
      winMounts: ['/custom/c'],
      execWsl: mkExec('/custom', '\\\\wsl.localhost\\Ubuntu\\custom'),
    }),
    Error,
  )

  const data = 'C:\\Users\\Public\\.dsh'
  for (const root of ['\\\\wsl.localhost\\Ubuntu', '\\\\wsl.localhost\\Ubuntu\\mnt', '\\\\wsl.localhost\\Ubuntu\\mnt\\c']) {
    assert.equal(withinCanonicalPath(data, root, 'win32'), false)
    assert.equal(withinCanonicalPath(data, root, 'win32', { protectData: true }), true)
  }
  const mounted = '\\\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\Public\\.dsh'
  assert.equal(withinCanonicalPath(mounted, data, 'win32'), false)
  assert.equal(withinCanonicalPath(mounted, data, 'win32', { protectData: true }), true)
  assert.equal(withinCanonicalPath('D:\\project', '\\\\wsl.localhost\\Ubuntu\\mnt\\c', 'win32'), false)
  assert.equal(withinCanonicalPath('C:\\Users\\Public\\.dsh', '\\\\wsl.localhost\\Ubuntu\\home\\user', 'win32'), false)
})

test('workspace-panel preserves WSL UNC Linux subpath case sensitivity and rejects case-mismatched subpath escapes', async (t) => {
  // Pure containment check across platforms (explicit win32): `app` must never match `App`.
  assert.equal(
    withinCanonicalPath('\\\\wsl.localhost\\Ubuntu\\home\\user\\App\\file.txt', '\\\\wsl$\\ubuntu\\home\\user\\App', 'win32'),
    true,
  )
  assert.equal(
    withinCanonicalPath('\\\\wsl.localhost\\Ubuntu\\home\\user\\app\\file.txt', '\\\\wsl.localhost\\Ubuntu\\home\\user\\App', 'win32'),
    false,
  )

  const tmp = mkdtempSync(join(tmpdir(), 'dsb-wsl-wpcase-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const dshHome = join(tmp, 'dsh-data')
  const teamDir = join(tmp, 'workspace')
  const workspaceRegistry = { get: () => ({ path: teamDir }), list: () => [] }
  const ctx = fakeContext({ services: { workspaceRegistry } })
  ctx.workspaceRegistry = workspaceRegistry
  ctx.sessions = {
    get: id => (id === 'b1' ? { id: 'b1', header: { cwd: '\\\\wsl.localhost\\Ubuntu\\home\\user\\app' } } : undefined),
  }
  const rt = {
    ctx,
    config: { workspace: teamDir },
    dshHome,
    home: join(dshHome, 'bot'),
    state: {
      workspaceId: 'ws-1',
      bots: {
        b1: {
          id: 'b1',
          name: 'CaseBot',
          workDir: '\\\\wsl.localhost\\Ubuntu\\home\\user\\App',
          extraDirs: [],
        },
      },
      rooms: {},
    },
    botOf: id => rt.state.bots[id],
    roomOf: id => rt.state.rooms[id],
    selfOf: id => (id === 'b1' ? 'b1' : undefined),
    extraDirsOf: () => [],
    load: async () => {},
    save: async () => {},
    isWslDistroRunning: async d => d.toLowerCase() === 'ubuntu',
    isFolder: async () => false,
    real: async p => p,
  }
  installFolders(rt)
  installWorkspacePanel(rt)

  // Requesting a case-mismatched root (`app` vs configured `App`) must never match authorized root.
  await assert.rejects(
    () => rt.workspaceEndpoint('list', {
      sessionId: 'b1',
      root: '\\\\wsl.localhost\\Ubuntu\\home\\user\\app',
      path: '',
    }),
    Error,
  )
})

test('WSL_RESOLVE_DIR_SCRIPT expands ~/ outside double quotes with /etc/passwd HOME fallback and ERR:missing', () => {
  assert.equal(/"[^"\n]*\$\{target#'~\/'\}/.test(WSL_RESOLVE_DIR_SCRIPT), false, 'must not embed single-quoted prefix strip inside double quotes')
  assert.ok(WSL_RESOLVE_DIR_SCRIPT.includes('HOME_DIR=${HOME:-}'), 'safely reads HOME under set -u')
  assert.ok(WSL_RESOLVE_DIR_SCRIPT.includes('/etc/passwd'), 'falls back to /etc/passwd when HOME is unset')
  assert.ok(WSL_RESOLVE_DIR_SCRIPT.includes("rest=${target#'~/'}"), 'strips ~/ prefix outside double quotes')
  assert.ok(WSL_RESOLVE_DIR_SCRIPT.includes("printf 'ERR:missing\\n'"), 'reports ERR:missing cleanly when HOME_DIR is empty')
})

test('folderEndpoint folder-list never forwards stopped, excluded, or device-prefixed WSL UNC paths to browse directoryPicker', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsb-wsl-browse-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const teamDir = join(tmp, 'workspace')
  let browseCalls = 0
  const workspaceRegistry = { get: () => ({ path: teamDir }), list: () => [] }
  const ctx = fakeContext({
    services: {
      workspaceRegistry,
      directoryPicker: {
        capability: () => ({
          kind: 'browse',
          list: async () => {
            browseCalls += 1
            return { path: teamDir, home: teamDir, crumbs: [], entries: [], truncated: false }
          },
        }),
      },
    },
  })
  ctx.workspaceRegistry = workspaceRegistry
  const rt = {
    ctx,
    config: { workspace: teamDir },
    dshHome: join(tmp, 'dsh'),
    home: join(tmp, 'dsh', 'bot'),
    state: { workspaceId: 'ws-1', bots: {}, rooms: {} },
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    isWslDistroRunning: async d => d.toLowerCase() === 'ubuntu',
    normalizeWslDirInput: async (raw, opts) => normalizeWslDirInput(raw, {
      platform: 'win32',
      wslExe: 'C:\\Windows\\System32\\wsl.exe',
      isDistroRunning: async d => d.toLowerCase() === 'ubuntu',
      execWsl: async () => ({ ok: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }),
      ...opts,
    }),
  }
  installFolders(rt)

  for (const blocked of [
    '\\\\wsl.localhost\\Ubuntu-Recovery\\home\\user',
    '\\\\wsl.localhost\\docker-desktop\\tmp',
    '\\\\?\\UNC\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\Public\\.dsh',
  ]) {
    await assert.rejects(
      () => rt.folderEndpoint('folder-list', { path: blocked }),
      Error,
      `folder-list rejects ${blocked} without calling browse.list`,
    )
  }
  assert.equal(browseCalls, 0, 'browse.list must never be called for WSL UNC paths')
})

test('withinCanonicalPath fails closed under protectData on malformed/excluded/custom-automount/cross-distro WSL UNC paths', (t) => {
  t.after(() => clearWslDistroDriveMounts())
  const data = 'C:\\Users\\alice\\.dsh'
  for (const malformed of [
    '\\\\wsl.localhost\\docker-desktop\\mnt\\c\\Users\\alice\\.dsh',
    '\\\\?\\UNC\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\alice\\.dsh',
    '\\\\wsl.localhost.\\Ubuntu\\mnt\\c\\Users\\alice\\.dsh',
  ]) {
    assert.equal(withinCanonicalPath(malformed, data, 'win32'), false, `allow check refuses ${malformed}`)
    assert.equal(withinCanonicalPath(malformed, data, 'win32', { protectData: true }), true, `deny check fails closed on ${malformed}`)
    assert.equal(withinCanonicalPath(data, malformed, 'win32', { protectData: true }), true, `reverse deny check fails closed on ${malformed}`)
  }

  // Custom [automount] root = / (/c/...)
  assert.equal(withinCanonicalPath('\\\\wsl.localhost\\Ubuntu\\c\\Users\\alice\\.dsh', data, 'win32'), false)
  assert.equal(withinCanonicalPath('\\\\wsl.localhost\\Ubuntu\\c\\Users\\alice\\.dsh', data, 'win32', { protectData: true }), true)

  // Registered custom [automount] root = /custom
  setWslDistroDriveMounts('Ubuntu', new Map([['c', '/custom/c']]), ['/custom/c'])
  assert.equal(withinCanonicalPath('\\\\wsl.localhost\\Ubuntu\\custom\\c\\Users\\alice\\.dsh', data, 'win32', { protectData: true }), true)
  assert.equal(withinCanonicalPath(data, '\\\\wsl.localhost\\Ubuntu\\custom', 'win32', { protectData: true }), true)

  // Cross-distro /mnt/<drive> aliases under protectData
  const uPath = '\\\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\alice\\secret'
  const dPath = '\\\\wsl.localhost\\Debian\\mnt\\c\\Users\\alice\\secret'
  assert.equal(withinCanonicalPath(uPath, dPath, 'win32'), false)
  assert.equal(withinCanonicalPath(uPath, dPath, 'win32', { protectData: true }), true)
})

test('events/probes assertSafeFolderPath guards malformed, excluded, and stopped WSL UNC paths before stat', async (t) => {
  if (process.platform !== 'win32') return
  const tmp = mkdtempSync(join(tmpdir(), 'dsb-wsl-probes-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const dshHome = join(tmp, 'dsh')
  const home = join(dshHome, 'bot')
  const teamDir = join(tmp, 'team')
  let normalizeCalls = 0
  const rt = {
    config: { workspace: teamDir },
    dshHome,
    home,
    state: { bots: {}, rooms: {} },
    teamFolder: () => teamDir,
    workDirOf: () => undefined,
    botOf: () => undefined,
    findBot: () => undefined,
    normalizeWslDirInput: async (raw, opts) => {
      normalizeCalls += 1
      return normalizeWslDirInput(raw, {
        platform: 'win32',
        wslExe: 'C:\\Windows\\System32\\wsl.exe',
        isDistroRunning: async d => d.toLowerCase() === 'ubuntu',
        execWsl: async () => ({ ok: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }),
        ...opts,
      })
    },
  }
  const runner = createProbeRunner(rt, { getWatch: () => null, listWatches: () => [] })
  t.after(() => runner.dispose())

  for (const blocked of [
    '\\\\wsl.localhost\\Ubuntu-Recovery\\home\\user',
    '\\\\wsl.localhost\\docker-desktop\\tmp',
    '\\\\?\\UNC\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\Public\\.dsh',
    '\\\\wsl.localhost.\\Ubuntu\\home\\user',
  ]) {
    await assert.rejects(
      () => runner.assertSafeFolderPath(blocked),
      err => err?.code === 'bot/invalid',
      `assertSafeFolderPath rejects ${blocked}`,
    )
  }
  assert.equal(normalizeCalls, 1, 'malformed/excluded UNC paths fail before normalizeWslDirInput; only valid stopped distro reaches it')
})
