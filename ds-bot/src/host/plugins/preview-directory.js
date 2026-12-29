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

// Bind the bytes we parse to the opened file, even if an entry changes during traversal.
async function readEntry(path, expected) {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== expected.ino || stat.dev !== expected.dev
      || stat.size !== expected.size || relative(path, await realpath(path))) throw invalid('Plugin entry changed')
    const bytes = Buffer.alloc(stat.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== stat.size) throw invalid('Plugin file changed size')
    return bytes.subarray(0, offset)
  } finally {
    await handle.close()
  }
}

export async function realPluginDirectory(path) {
  const expected = await lstat(path)
  if (!expected.isDirectory()) throw invalid('Choose a directory without links')
  const actual = await realpath(path)
  const current = await lstat(actual)
  if (!current.isDirectory() || current.ino !== expected.ino || current.dev !== expected.dev) {
    throw invalid('Unsafe plugin directory')
  }
  return actual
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

  async function walk(dir, prefix, depth) {
    if (depth > 32 || relative(dir, await realpath(dir))) throw invalid('Unsafe plugin directory')
    const names = []
    for await (const entry of await opendir(dir)) {
      if (++count > MAX_ENTRIES) throw invalid('Too many plugin entries')
      names.push(entry.name)
    }
    if (!prefix && !names.includes('plugin.json')) throw invalid('Missing plugin.json')
    for (const name of names.sort()) {
      signal?.throwIfAborted()
      const key = prefix + name
      if (key.length > 1024 || /[\\:\u0000-\u001f\ufffd]/.test(name)) throw invalid('Invalid plugin path')
      const full = join(dir, name)
      const stat = await lstat(full)
      if (stat.isDirectory()) {
        directories.add(key)
        hash.update(JSON.stringify(['dir', key]))
        await walk(full, key + '/', depth + 1)
      } else {
        if (!stat.isFile() || stat.nlink !== 1) throw invalid('Plugin links and special files are not supported')
        total += stat.size
        const manifest = MANIFEST.test(key)
        if (stat.size > (manifest ? 1024 * 1024 : MAX_FILE) || total > MAX_TOTAL) throw invalid('Plugin size limit exceeded')
        const bytes = await readEntry(full, stat)
        hash.update(JSON.stringify(['file', key, bytes.length])).update(bytes)
        files.set(key, manifest ? bytes : null)
      }
    }
  }

  const rootReal = await realPluginDirectory(root).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw invalid('Choose a local plugin directory')
    throw error
  })
  await walk(rootReal, '', 0)
  return { sourceCandidate: root, fingerprint: hash.digest('hex'), ...parsePluginPreview(files, directories, onMcp) }
}
