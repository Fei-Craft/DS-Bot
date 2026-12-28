import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { parsePluginPreview } from './preview-manifest.js'

const MAX_ENTRIES = 2048
const MAX_FILE = 8 * 1024 * 1024
const MAX_TOTAL = 64 * 1024 * 1024
const MANIFEST = /^(?:plugin\.json|mcp\.json|skills\/[^/]+\/SKILL\.md)$/
const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

export function validatePluginEntry(name, relativePath) {
  if (relativePath.length > 1024 || /[\\:\p{Cc}\ufffd]/u.test(name)) throw invalid('Invalid plugin path')
}

function mapEntryError(error) {
  if (error?.code === 'ELOOP' || error?.code === 'ENOTDIR') return invalid('Plugin links and special files are not supported')
  if (error?.code === 'ENOENT' || error?.code === 'EISDIR') return invalid('Plugin entry changed')
  return error
}

// Bind the bytes we parse to the opened file, even if an entry changes during traversal.
export async function readEntry(path, expected) {
  let handle
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  } catch (error) {
    throw mapEntryError(error)
  }
  try {
    const stat = await handle.stat()
    let resolved
    try {
      resolved = await realpath(path)
    } catch (error) {
      throw mapEntryError(error)
    }
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== expected.ino || stat.dev !== expected.dev
      || stat.size !== expected.size || relative(path, resolved)) throw invalid('Plugin entry changed')
    const bytes = Buffer.alloc(stat.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== stat.size) throw invalid('Plugin file changed size')
    return { bytes: bytes.subarray(0, offset), executable: Boolean(stat.mode & 0o100) }
  } finally {
    await handle.close()
  }
}

// Hold an O_NOFOLLOW directory descriptor on POSIX and verify dev/ino identity
// around enumeration to close the lstat-to-opendir symlink swap window.
async function openPinnedDir(dir, expected) {
  if (process.platform === 'win32') return null
  let handle
  try {
    handle = await open(dir, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0))
  } catch (error) {
    throw mapEntryError(error)
  }
  try {
    const stat = await handle.stat()
    if (!stat.isDirectory()) throw invalid('Plugin links and special files are not supported')
    if (expected && (stat.ino !== expected.ino || stat.dev !== expected.dev)) throw invalid('Plugin entry changed')
    return handle
  } catch (error) {
    await handle.close().catch(() => {})
    throw error
  }
}

async function verifyDirIdentity(dir, expected) {
  let resolved
  let stat
  try {
    resolved = await realpath(dir)
    stat = await lstat(dir)
  } catch (error) {
    throw mapEntryError(error)
  }
  if (relative(dir, resolved)) throw invalid('Unsafe plugin directory')
  if (!stat.isDirectory()) throw invalid('Plugin links and special files are not supported')
  if (expected && (stat.ino !== expected.ino || stat.dev !== expected.dev)) throw invalid('Plugin entry changed')
  return stat
}

export async function previewPluginDirectory(path, signal, onMcp) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0') || /^[/\\]{2}/.test(path)
    || (process.platform === 'win32' && !/^[a-z]:[/\\]/i.test(path))) throw invalid('Choose a local plugin directory')
  const root = resolve(path)
  const files = new Map()
  const directories = new Set()
  const hash = createHash('sha256')
  let count = 0
  let total = 0

  async function walk(dir, prefix, depth, expected) {
    if (depth > 32) throw invalid('Unsafe plugin directory')
    const pinned = await openPinnedDir(dir, expected)
    try {
      const current = await verifyDirIdentity(dir, expected)
      const names = []
      for await (const entry of await opendir(dir)) {
        if (++count > MAX_ENTRIES) throw invalid('Too many plugin entries')
        names.push(entry.name)
      }
      await verifyDirIdentity(dir, current)
      if (!prefix && !names.includes('plugin.json')) throw invalid('Missing plugin.json')
      for (const name of names.sort()) {
        signal?.throwIfAborted()
        const key = prefix + name
        validatePluginEntry(name, key)
        const full = join(dir, name)
        const stat = await lstat(full).catch(error => { throw mapEntryError(error) })
        if (stat.isDirectory()) {
          directories.add(key)
          hash.update(JSON.stringify(['dir', key]))
          await walk(full, key + '/', depth + 1, stat)
        } else {
          if (!stat.isFile() || stat.nlink !== 1) throw invalid('Plugin links and special files are not supported')
          total += stat.size
          const manifest = MANIFEST.test(key)
          if (stat.size > (manifest ? 1024 * 1024 : MAX_FILE) || total > MAX_TOTAL) throw invalid('Plugin size limit exceeded')
          const { bytes, executable } = await readEntry(full, stat)
          hash.update(JSON.stringify(['file', key, bytes.length, executable])).update(bytes)
          files.set(key, manifest ? bytes : null)
        }
      }
    } finally {
      await pinned?.close()
    }
  }

  const rootStat = await lstat(root).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw invalid('Choose a local plugin directory')
    throw error
  })
  if (!rootStat.isDirectory()) throw invalid('Choose a directory without links')
  const rootReal = await realpath(root).catch(error => { throw mapEntryError(error) })
  const current = await lstat(rootReal).catch(error => { throw mapEntryError(error) })
  if (!current.isDirectory() || current.dev !== rootStat.dev || current.ino !== rootStat.ino) throw invalid('Plugin directory changed')
  await walk(rootReal, '', 0, current)
  return { sourceCandidate: root, canonicalSourcePath: rootReal, fingerprint: hash.digest('hex'), ...parsePluginPreview(files, directories, onMcp) }
}
