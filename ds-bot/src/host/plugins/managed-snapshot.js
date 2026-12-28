import { constants } from 'node:fs'
import { lstat, mkdir, open, opendir, realpath, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { syncDir } from '../files.js'

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

function mapStageError(error) {
  if (error?.code === 'ELOOP' || error?.code === 'ENOTDIR') return invalid('Plugin links and special files are not supported')
  if (error?.code === 'ENOENT' || error?.code === 'EISDIR') return invalid('Plugin entry changed')
  return error
}

// Hold an O_NOFOLLOW directory descriptor on POSIX and verify dev/ino identity
// around enumeration to close the lstat-to-opendir symlink swap window.
async function openPinnedDir(dir, expected) {
  if (process.platform === 'win32') return null
  let handle
  try {
    handle = await open(dir, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0))
  } catch (error) {
    throw mapStageError(error)
  }
  try {
    const stat = await handle.stat()
    if (!stat.isDirectory()) throw new Error('Unsafe plugin directory')
    if (expected && (stat.ino !== expected.ino || stat.dev !== expected.dev)) throw new Error('Plugin directory changed')
    return handle
  } catch (error) {
    await handle.close().catch(() => {})
    throw error
  }
}

async function verifyDirIdentity(dir, expected) {
  const resolved = await realpath(dir).catch(error => { throw mapStageError(error) })
  if (relative(dir, resolved)) throw new Error('Unsafe plugin directory')
  const stat = await lstat(dir).catch(error => { throw mapStageError(error) })
  if (!stat.isDirectory()) throw new Error('Unsafe plugin directory')
  if (expected && (stat.ino !== expected.ino || stat.dev !== expected.dev)) throw new Error('Plugin directory changed')
  return stat
}

export async function stagePlugin(source, destination, signal) {
  const root = await lstat(source).catch(error => { throw mapStageError(error) })
  if (!root.isDirectory()) throw new Error('Unsafe plugin directory')
  source = await realpath(source).catch(error => { throw mapStageError(error) })
  const current = await lstat(source).catch(error => { throw mapStageError(error) })
  if (!current.isDirectory() || current.dev !== root.dev || current.ino !== root.ino) throw new Error('Plugin directory changed')
  let entries = 0
  let total = 0
  async function copy(dir, target, depth, expected) {
    if (depth > 32) throw new Error('Unsafe plugin directory')
    const pinned = await openPinnedDir(dir, expected)
    try {
      const dirStat = await verifyDirIdentity(dir, expected)
      const names = []
      for await (const { name } of await opendir(dir)) {
        signal?.throwIfAborted()
        if (++entries > 2048) throw new Error('Too many plugin entries')
        names.push(name)
      }
      await verifyDirIdentity(dir, dirStat)
      for (const name of names) {
        signal?.throwIfAborted()
        const path = join(dir, name)
        if (relative(source, path).length > 1024 || /[\\:\p{Cc}\ufffd]/u.test(name)) throw new Error('Invalid plugin path')
        const stat = await lstat(path).catch(error => { throw mapStageError(error) })
        const out = join(target, name)
        if (stat.isDirectory()) {
          await mkdir(out, { mode: 0o700 })
          await copy(path, out, depth + 1, stat)
          continue
        }
        if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe plugin entry')
        total += stat.size
        if (stat.size > 8 * 1024 * 1024 || total > 64 * 1024 * 1024) throw new Error('Plugin size limit exceeded')
        const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch(error => { throw mapStageError(error) })
        try {
          const current = await file.stat()
          const resolvedPath = await realpath(path).catch(error => { throw mapStageError(error) })
          if (!current.isFile() || current.nlink !== 1 || current.dev !== stat.dev || current.ino !== stat.ino
            || relative(path, resolvedPath)) throw new Error('Plugin entry changed')
          const bytes = Buffer.alloc(stat.size + 1)
          let offset = 0
          while (offset < bytes.length) {
            const { bytesRead } = await file.read(bytes, offset, bytes.length - offset)
            if (!bytesRead) break
            offset += bytesRead
          }
          if (offset !== stat.size) throw new Error('Plugin file changed size')
          await writeFile(out, bytes.subarray(0, offset), { flag: 'wx', mode: current.mode & 0o100 ? 0o700 : 0o600, flush: true, signal })
        } finally {
          await file.close()
        }
      }
      await syncDir(target)
    } finally {
      await pinned?.close()
    }
  }
  await copy(source, destination, 0, current)
}
