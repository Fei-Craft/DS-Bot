import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cleanLocalTarget, isRemoteLocalTarget, isUncPath } from '../src/host/local-targets.js'
import { folderNameOk } from '../src/host/folders.js'
import {
  formatCanonicalWslUnc,
  isPosixAbsolutePath,
  isPseudoLinuxPath,
  isWslHomeShortcut,
  isWslUncPath,
  normalizeWslDirInput,
  parseWslUncPath,
  toGuestPath,
  toHostPath,
  withinCanonicalPath,
} from '../src/host/local-agents/wsl-paths.js'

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

  // Control characters and invalid segment names remain rejected by folderNameOk.
  assert.equal(folderNameOk('bad\x00name', 'win32'), false)
  assert.equal(folderNameOk('..', 'win32'), false)
  assert.equal(folderNameOk('proj', 'win32'), true)
})
