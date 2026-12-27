import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { parsePluginPreview, presetPath } from './preview-manifest.js'
import { isPluginFilename } from './managed-path.js'

const MAX_ENTRIES = 2048
const MAX_FILE = 8 * 1024 * 1024
const MAX_TOTAL = 64 * 1024 * 1024
const MANIFEST = /^(?:plugin\.json|mcp\.json|skills\/[^/]+\/SKILL\.md)$/

// Bind the bytes we parse to the opened file, even if an entry changes during traversal.
async function readEntry(path, expected) {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== expected.ino || stat.dev !== expected.dev
      || stat.size !== expected.size || relative(path, await realpath(path))) throw new Error('Plugin entry changed')
    const bytes = Buffer.alloc(stat.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== stat.size) throw new Error('Plugin file changed size')
    return bytes.subarray(0, offset)
  } finally {
    await handle.close()
  }
}

export async function previewPluginDirectory(path, signal, onMcp, onPreset, options = {}) {
  let includeLegacy = options?.includeLegacy === true
  if (onPreset && typeof onPreset === 'object') {
    includeLegacy = onPreset.includeLegacy === true
    onPreset = undefined
  }
  if (typeof path !== 'string' || !isAbsolute(path) || /^[/\\]{2}/.test(path)
    || (process.platform === 'win32' && !/^[a-z]:[/\\]/i.test(path))) throw new Error('Choose a local plugin directory')
  const selected = resolve(path)
  if (!(await lstat(selected)).isDirectory()) throw new Error('Choose a directory without links')
  const root = await realpath(selected)
  const files = new Map()
  const directories = new Set()
  const hash = createHash('sha256')
  const legacyHash = includeLegacy ? createHash('sha256') : null
  let count = 0
  let total = 0

  async function walk(dir, prefix, depth) {
    if (depth > 32 || relative(dir, await realpath(dir))) throw new Error('Unsafe plugin directory')
    const names = []
    for await (const entry of await opendir(dir)) {
      if (++count > MAX_ENTRIES) throw new Error('Too many plugin entries')
      names.push(entry.name)
    }
    if (!prefix && !names.includes('plugin.json')) throw new Error('Missing plugin.json')
    for (const name of names.sort()) {
      signal?.throwIfAborted()
      const key = prefix + name
      if (key.length > 1024 || !isPluginFilename(name)) throw new Error('Invalid plugin path')
      const full = join(dir, name)
      const stat = await lstat(full)
      if (stat.isDirectory()) {
        directories.add(key)
        const dirEntry = JSON.stringify(['dir', key])
        hash.update(dirEntry)
        legacyHash?.update(dirEntry)
        await walk(full, key + '/', depth + 1)
      } else {
        if (!stat.isFile() || stat.nlink !== 1) throw new Error('Plugin links and special files are not supported')
        total += stat.size
        const manifest = MANIFEST.test(key) || presetPath.test(key)
        if (stat.size > (manifest ? 1024 * 1024 : MAX_FILE) || total > MAX_TOTAL) throw new Error('Plugin size limit exceeded')
        const bytes = await readEntry(full, stat)
        // Keep non-executable digests unchanged while binding the user-exec bit that
        // stagePlugin preserves (0o700 vs 0o600) into the fingerprint.
        const header = (stat.mode & 0o100) !== 0 ? ['file', key, bytes.length, 'exec'] : ['file', key, bytes.length]
        hash.update(JSON.stringify(header)).update(bytes)
        legacyHash?.update(JSON.stringify(['file', key, bytes.length])).update(bytes)
        files.set(key, manifest ? bytes : null)
      }
    }
  }

  await walk(root, '', 0)
  return {
    sourceCandidate: root,
    fingerprint: hash.digest('hex'),
    ...(legacyHash ? { legacyFingerprint: legacyHash.digest('hex') } : {}),
    ...parsePluginPreview(files, directories, onMcp, onPreset),
  }
}
