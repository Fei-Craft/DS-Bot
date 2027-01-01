// Deterministic SHA-256 content hashing of an installed plugin directory tree.
//
// The hash feeds the plugin consent fingerprint: when the executable bytes of a
// locally installed plugin change, the fingerprint changes and prior consent no
// longer covers the new code. Hashing is deterministic across platforms and runs:
// entries are visited in sorted byte order and NFC-normalized form (macOS stores
// filenames in NFD), file content is hashed together with its relative path and
// entry kind, and symlink targets are hashed as text without following them. A
// symlink that would escape the plugin directory is rejected outright, and
// zip/symlink bombs are capped by file-count and byte limits.
//
// `node_modules` and `.git` directory CONTENTS are deliberately excluded: registry
// and file installs carry dependency trees a fingerprint cannot meaningfully bind
// (pnpm hardlink stores are shared across packages), and a local `link:` plugin's
// development dependencies would blow the file-count cap without adding any signal
// about the plugin's own executable surface. Their presence is still structural:
// the directory entry itself is hashed, only its children are skipped. A plugin
// that smuggles executable code into `node_modules` is covered indirectly — the
// version pin and the package's own files are what executes first, and the kill
// list covers supply-chain incidents by id, range, or hash.
import { createHash } from 'node:crypto'
import { lstat, open, readdir, readFile, readlink, realpath } from 'node:fs/promises'
import { constants, createReadStream } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

export const CONTENT_HASH_LIMITS = Object.freeze({
  maxFiles: 5000,
  maxBytes: 256 * 1024 * 1024,
})

// Git-style racy-clean window: entries whose mtime or ctime is within this window
// of the scan start timestamp are never trusted from cache on subsequent lookups.
export const CONTENT_HASH_RACY_WINDOW_MS = 2000
export const CONTENT_HASH_CACHE_MAX_ENTRIES = 64

export function formatByteLimit(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return `${bytes} byte`
  const units = [
    { size: 1024 * 1024 * 1024, label: 'GB' },
    { size: 1024 * 1024, label: 'MB' },
    { size: 1024, label: 'KB' },
  ]
  for (const { size, label } of units) {
    if (bytes >= size) {
      const value = bytes / size
      return `${Number.isInteger(value) ? value : Number(value.toFixed(1))} ${label}`
    }
  }
  return `${bytes} byte`
}

export class ContentHashError extends Error {
  constructor(code, message, options = undefined) {
    super(message, options)
    this.name = 'ContentHashError'
    this.code = code
  }
}

export function isOversizedHashError(error) {
  return error?.code === 'too-large' || error?.code === 'too-many-files'
}

// Electron's `app.asar` is a virtual filesystem: while the archive is being
// unpacked or replaced, a tree inside it can be unreadable for a moment and then
// readable again. Those raw fs errors are the only ones worth one bounded retry —
// a security verdict (ContentHashError) is deterministic, and a plain plugin
// directory has no such window.
const TRANSIENT_HASH_READ_CODES = new Set(['ENOENT', 'EBUSY', 'EACCES', 'EPERM'])

export function isAsarPath(dir) {
  if (typeof dir !== 'string' || !dir) return false
  return dir.split(/[\\/]+/).some((part) => /\.asar(?:\.unpacked)?$/i.test(part))
}

// True only for paths inside a packed `.asar` archive (excluding `.asar.unpacked`,
// which is an ordinary directory on disk). Electron's `asar-fs-wrapper` (<= 44)
// intercepts `fs.open` / `fs.createReadStream` via `archive.copyFileOut()`, extracting
// every read file to `%TEMP%/<uuid>.tmp` and caching that temp path; if the temp file
// disappears, subsequent `createReadStream` calls throw persistent `ENOENT` on the
// stale `.tmp` path. `fs.promises.readFile` reads directly from the archive fd without
// creating temp files.
export function isPackedAsarPath(dir) {
  if (typeof dir !== 'string' || !dir) return false
  return dir.split(/[\\/]+/).some((part) => /\.asar$/i.test(part))
}

const ASAR_DIRECT_READ_MAX_BYTES = 64 * 1024 * 1024

export function isTransientHashReadError(error) {
  if (!error) return false
  // A ContentHashError is normally a deterministic verdict (symlink escape, size caps)
  // and must never be retried. `unreadable` is the one exception: the root probe wraps
  // the raw fs error as `cause`, and that raw code is what separates a transient
  // archive swap from a real permission problem.
  const code = error instanceof ContentHashError
    ? (error.code === 'unreadable' ? error.cause?.code : undefined)
    : error.code
  return TRANSIENT_HASH_READ_CODES.has(code)
}

function updateField(hash, value) {
  const buf = typeof value === 'string' ? Buffer.from(value, 'utf8') : value
  const len = Buffer.allocUnsafe(4)
  len.writeUInt32BE(buf.byteLength, 0)
  hash.update(len)
  hash.update(buf)
}

async function hashFileDigestStream(filePath, remaining, createReadStreamOf, handle) {
  const fileHash = createHash('sha256')
  let bytes = 0
  await new Promise((resolvePromise, reject) => {
    const stream = createReadStreamOf(filePath, handle ? { fd: handle } : undefined)
    stream.on('error', reject)
    stream.on('data', (chunk) => {
      remaining.bytes -= chunk.byteLength
      if (remaining.bytes < 0) {
        stream.destroy()
        reject(new ContentHashError('too-large', `Plugin directory exceeds the ${formatByteLimit(remaining.limit)} content hash limit.`))
        return
      }
      bytes += chunk.byteLength
      fileHash.update(chunk)
    })
    stream.on('end', resolvePromise)
  })
  return { digest: fileHash.digest(), bytes }
}

async function hashFileDigestDirect(filePath, statSize, remaining, readFileOf = readFile) {
  if (Number.isFinite(statSize) && statSize > remaining.bytes) {
    throw new ContentHashError('too-large', `Plugin directory exceeds the ${formatByteLimit(remaining.limit)} content hash limit.`)
  }
  const raw = await readFileOf(filePath)
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
  const bytes = buf.byteLength
  remaining.bytes -= bytes
  if (remaining.bytes < 0) {
    throw new ContentHashError('too-large', `Plugin directory exceeds the ${formatByteLimit(remaining.limit)} content hash limit.`)
  }
  const fileHash = createHash('sha256')
  fileHash.update(buf)
  return { digest: fileHash.digest(), bytes }
}

/**
 * Resolve the plugin root and prove it is a readable directory.
 *
 * These are the first reads of a hash, and during an `app.asar` replacement they are
 * the first ones to fail — so both keep the raw fs error as `cause`: a security
 * verdict must stay deterministic, but a transient read has to stay classifiable.
 * The fs calls are injectable so tests can exercise that failure without racing a
 * real archive swap.
 *
 * @param {string} dir - absolute path of the installed plugin directory
 * @returns {Promise<string>} the resolved directory
 * @throws {ContentHashError} `unreadable` (raw fs error as `cause`) or `not-directory`
 */
export async function resolvePluginRoot(dir, { realpath: realpathOf = realpath, lstat: lstatOf = lstat } = {}) {
  const root = resolve(dir)
  let rootReal
  try {
    rootReal = await realpathOf(root)
  } catch (error) {
    throw new ContentHashError('unreadable', `Plugin directory "${root}" cannot be read.`, { cause: error })
  }
  let rootStat
  try {
    rootStat = await lstatOf(rootReal)
  } catch (error) {
    throw new ContentHashError('unreadable', `Plugin directory "${root}" cannot be read.`, { cause: error })
  }
  if (!rootStat.isDirectory()) {
    throw new ContentHashError('not-directory', `Plugin path "${root}" is not a directory.`)
  }
  return rootReal
}

const SKIP_DIR_CONTENTS = new Set(['node_modules', '.git'])

function updateStatMeta(hash, stat) {
  updateField(hash, `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`)
}

function recordNewestTs(current, stat) {
  if (!Number.isFinite(stat.mtimeMs) || !Number.isFinite(stat.ctimeMs)) return Infinity
  return Math.max(current, stat.mtimeMs, stat.ctimeMs)
}

async function collectTreeMeta(rootReal, { maxFiles = CONTENT_HASH_LIMITS.maxFiles } = {}) {
  const rootStat = await lstat(rootReal)
  const metaHash = createHash('sha256')
  updateField(metaHash, 'root')
  updateField(metaHash, rootReal)
  updateStatMeta(metaHash, rootStat)
  let newestTs = recordNewestTs(-Infinity, rootStat)
  let files = 0
  const entries = []

  const walk = async (current) => {
    const dirEntries = await readdir(current, { withFileTypes: true })
    // Sort on NFC-normalized names in codepoint order so macOS (NFD filenames) and
    // Linux/Windows (usually NFC) hash one tree identically.
    dirEntries.sort((a, b) => {
      const an = a.name.normalize('NFC')
      const bn = b.name.normalize('NFC')
      return an < bn ? -1 : an > bn ? 1 : 0
    })
    for (const entry of dirEntries) {
      const full = join(current, entry.name)
      const rel = relative(rootReal, full).split(sep).join('/').normalize('NFC')
      const stat = await lstat(full)
      newestTs = recordNewestTs(newestTs, stat)
      if (stat.isSymbolicLink()) {
        const target = await readlink(full)
        // Never follow symlinks. A symlink that would leave the plugin tree means the
        // tree's content is not self-contained: refuse to fingerprint it at all rather
        // than binding consent to bytes outside the hashed boundary.
        const resolvedTarget = resolve(current, target)
        // Canonicalize existing targets via `realpath` so an intra-tree absolute
        // symlink spelled through a symlinked ancestor (e.g. `/var/...` vs
        // `/private/var/...` on macOS) is not misread as an escape, while also
        // catching multi-hop chains that ultimately resolve outside `rootReal`.
        // Dangling targets fall back to lexical resolution so escapes fail closed.
        const canonicalTarget = await realpath(resolvedTarget).catch(() => resolvedTarget)
        const inner = relative(rootReal, canonicalTarget)
        const inside = inner === '' || (!isAbsolute(inner) && inner !== '..' && !inner.startsWith(`..${sep}`))
        if (!inside) {
          throw new ContentHashError('symlink-escape', `Symlink "${rel}" escapes the plugin directory.`)
        }
        const targetNfc = target.normalize('NFC')
        updateField(metaHash, 'link')
        updateField(metaHash, rel)
        updateField(metaHash, targetNfc)
        updateStatMeta(metaHash, stat)
        entries.push({ kind: 'link', rel, targetNfc })
        files += 1
      } else if (stat.isDirectory()) {
        updateField(metaHash, 'dir')
        updateField(metaHash, rel)
        updateStatMeta(metaHash, stat)
        entries.push({ kind: 'dir', rel })
        files += 1
        if (files > maxFiles) {
          throw new ContentHashError('too-many-files', `Plugin directory exceeds the ${maxFiles} file content hash limit.`)
        }
        if (!SKIP_DIR_CONTENTS.has(entry.name)) {
          await walk(full)
        }
        continue
      } else if (stat.isFile()) {
        files += 1
        if (files > maxFiles) {
          throw new ContentHashError('too-many-files', `Plugin directory exceeds the ${maxFiles} file content hash limit.`)
        }
        updateField(metaHash, 'file')
        updateField(metaHash, rel)
        updateStatMeta(metaHash, stat)
        entries.push({ kind: 'file', rel, full, size: stat.size, dev: stat.dev, ino: stat.ino })
      } else {
        // Sockets, fifos and device nodes have no portable content; record kind + path only.
        updateField(metaHash, 'other')
        updateField(metaHash, rel)
        updateStatMeta(metaHash, stat)
        entries.push({ kind: 'other', rel })
        files += 1
      }
      if (files > maxFiles) {
        throw new ContentHashError('too-many-files', `Plugin directory exceeds the ${maxFiles} file content hash limit.`)
      }
    }
  }

  await walk(rootReal)
  return { metaSig: metaHash.digest('hex'), newestTs, files, entries }
}

// A later entry can change while earlier files are being hashed. Never read a
// different inode, and avoid waiting for a writer if a file became a FIFO.
const noFollow = process.platform === 'win32' ? 0 : (constants.O_NOFOLLOW ?? 0)
const readFlags = process.platform === 'win32' ? constants.O_RDONLY
  : constants.O_RDONLY | noFollow | (constants.O_NONBLOCK ?? 0)

async function hashCollectedFile(item, remaining, packedAsar, readFileOf, createReadStreamOf) {
  const changed = () => new ContentHashError('symlink-escape', `Plugin file "${item.rel}" changed during hashing.`)
  // Electron provides virtual archive entries, not disk inodes. Keep direct
  // archive reads to avoid extracting the entry to a temporary file (#4064).
  const virtual = packedAsar && process.versions.electron && !process.noAsar && isPackedAsarPath(item.full)
  if (virtual || !noFollow) {
    const current = await lstat(item.full)
    if (!current.isFile()) throw changed()
  }
  let handle
  try {
    if (!virtual) {
      handle = await open(item.full, readFlags)
      const current = await handle.stat()
      if (!current.isFile() || current.dev !== item.dev || current.ino !== item.ino) throw changed()
    }
    if (packedAsar && (!Number.isFinite(item.size) || item.size <= ASAR_DIRECT_READ_MAX_BYTES)) {
      return await hashFileDigestDirect(handle ?? item.full, item.size, remaining, readFileOf)
    }
    return await hashFileDigestStream(item.full, remaining, createReadStreamOf, handle)
  } catch (err) {
    if (err.code === 'ELOOP' || err.code === 'EISDIR') throw changed()
    throw err
  } finally {
    await handle?.close()
  }
}

async function hashCollectedEntries(entries, maxBytes, {
  packedAsar = false,
  readFile: readFileOf = readFile,
  createReadStream: createReadStreamOf = createReadStream,
} = {}) {
  const hash = createHash('sha256')
  const remaining = { bytes: maxBytes, limit: maxBytes }
  let totalBytes = 0
  for (const item of entries) {
    // Length-prefixed binary framing ensures arbitrary bytes (including NULs) inside
    // filenames, symlink targets, or file contents can never collide across entries.
    if (item.kind === 'link') {
      updateField(hash, 'link')
      updateField(hash, item.rel)
      updateField(hash, item.targetNfc)
    } else if (item.kind === 'dir') {
      updateField(hash, 'dir')
      updateField(hash, item.rel)
    } else if (item.kind === 'file') {
      const { digest, bytes } = await hashCollectedFile(item, remaining, packedAsar, readFileOf, createReadStreamOf)
      totalBytes += bytes
      updateField(hash, 'file')
      updateField(hash, item.rel)
      updateField(hash, String(bytes))
      updateField(hash, digest)
    } else {
      updateField(hash, 'other')
      updateField(hash, item.rel)
    }
  }
  return { hash: hash.digest('hex'), bytes: totalBytes }
}

/**
 * Compute a deterministic SHA-256 over the directory tree rooted at `dir`.
 *
 * @param {string} dir - absolute path of the installed plugin directory
 * @param {{ maxFiles?: number, maxBytes?: number }} [limits]
 * @returns {Promise<{ hash: string, files: number, bytes: number }>}
 * @throws {ContentHashError} `symlink-escape` when a symlink resolves outside the tree,
 *   `too-many-files` / `too-large` past the caps, or rethrows fs errors for unreadable trees.
 */
export async function hashPluginTree(dir, {
  maxFiles = CONTENT_HASH_LIMITS.maxFiles,
  maxBytes = CONTENT_HASH_LIMITS.maxBytes,
  readFile: readFileOf = readFile,
  createReadStream: createReadStreamOf = createReadStream,
} = {}) {
  if (!dir || typeof dir !== 'string') throw new TypeError('hashPluginTree requires a directory path.')
  const root = resolve(dir)
  // The entry point itself may be a symlink: pnpm's isolated layout links
  // `<profile>/node_modules/<pkg>` into `.pnpm/`, and `link:` installs link the
  // development folder, so validating `lstat(root)` would reject every real
  // installation. The tree being hashed is the RESOLVED directory — validate that.
  // Symlink escapes are still caught strictly INSIDE the resolved tree below.
  const rootReal = await resolvePluginRoot(root)
  const packedAsar = isPackedAsarPath(rootReal) || isPackedAsarPath(root)
  const meta = await collectTreeMeta(rootReal, { maxFiles })
  const { hash, bytes } = await hashCollectedEntries(meta.entries, maxBytes, {
    packedAsar,
    readFile: readFileOf,
    createReadStream: createReadStreamOf,
  })
  return { hash, files: meta.files, bytes }
}

// This assumes a local filesystem with POSIX change times. A platform check
// cannot establish those semantics on exFAT, network or shared mounts.
const RELIABLE_CTIME_PLATFORMS = new Set(['darwin', 'linux', 'freebsd', 'openbsd', 'netbsd', 'sunos', 'aix'])

/**
 * POSIX `ctimeMs` is an unresettable metadata-change time (user-space `utimes` cannot
 * backdate it). On Win32, `stat.ctime` is typically creation time and content rewrites
 * followed by restoring `mtime` do not move a trusted change-time; unknown platforms
 * are unproven. Fail closed by disabling metadata-only cache hits outside this whitelist.
 */
export function isReliableCtimePlatform(platform = process.platform) {
  return typeof platform === 'string' && RELIABLE_CTIME_PLATFORMS.has(platform)
}

/**
 * Create a bounded LRU cache for plugin directory SHA-256 digests.
 *
 * Every call still resolves `rootReal`, walks the entire tree via `lstat`, checks
 * symlink boundaries, and enforces `maxFiles`. On reliable POSIX `ctime` platforms,
 * cached digests are reused only when `metaSig` matches and every entry is strictly older
 * than `cachedAt - racyWindowMs` (Git's racy-clean rule) and `bypassCache` is false.
 * On other platforms (`win32`, unknown), `getOrHash` always re-reads live bytes and
 * does not store metadata-only cache records.
 */
export function createContentHashCache({
  maxEntries = CONTENT_HASH_CACHE_MAX_ENTRIES,
  racyWindowMs = CONTENT_HASH_RACY_WINDOW_MS,
  now = Date.now,
  platform = process.platform,
} = {}) {
  const reliableCtime = isReliableCtimePlatform(platform)
  const entries = new Map()
  const invalidateRoot = (rootReal) => {
    const prefix = `${rootReal}\0`
    for (const key of entries.keys()) {
      if (key.startsWith(prefix)) entries.delete(key)
    }
  }
  return {
    async getOrHash(dir, {
      maxFiles = CONTENT_HASH_LIMITS.maxFiles,
      maxBytes = CONTENT_HASH_LIMITS.maxBytes,
      readFile: readFileOf = readFile,
      createReadStream: createReadStreamOf = createReadStream,
    } = {}, { bypassCache = false } = {}) {
      if (!dir || typeof dir !== 'string') throw new TypeError('hashPluginTree requires a directory path.')
      const scanStartedAt = now()
      const root = resolve(dir)
      const rootReal = await resolvePluginRoot(root)
      const packedAsar = isPackedAsarPath(rootReal) || isPackedAsarPath(root)
      if (bypassCache) invalidateRoot(rootReal)
      const meta = await collectTreeMeta(rootReal, { maxFiles })
      const key = `${rootReal}\0${maxFiles}:${maxBytes}`
      if (reliableCtime && !bypassCache) {
        // An approval scans without caps. Reuse it only if it fits this request.
        const candidate = entries.has(key) ? key : `${rootReal}\0Infinity:Infinity`
        const cached = entries.get(candidate)
        if (
          cached
          && cached.files <= maxFiles && cached.bytes <= maxBytes
          && cached.metaSig === meta.metaSig
          && Number.isFinite(meta.newestTs)
          && Number.isFinite(cached.newestTs)
          && meta.newestTs < cached.cachedAt - racyWindowMs
        ) {
          entries.delete(candidate)
          entries.set(candidate, cached)
          return { hash: cached.hash, files: cached.files, bytes: cached.bytes }
        }
      }
      const { hash, bytes } = await hashCollectedEntries(meta.entries, maxBytes, {
        packedAsar,
        readFile: readFileOf,
        createReadStream: createReadStreamOf,
      })
      const record = {
        hash,
        files: meta.files,
        bytes,
        metaSig: meta.metaSig,
        cachedAt: scanStartedAt,
        newestTs: meta.newestTs,
      }
      if (reliableCtime && maxEntries > 0) {
        entries.delete(key)
        while (entries.size >= maxEntries) {
          entries.delete(entries.keys().next().value)
        }
        entries.set(key, record)
      }
      return { hash, files: meta.files, bytes }
    },
    async invalidate(dir) {
      if (!dir || typeof dir !== 'string') return
      const resolved = resolve(dir)
      invalidateRoot(resolved)
      const real = await realpath(resolved).catch(() => null)
      if (real && real !== resolved) invalidateRoot(real)
    },
    clear() {
      entries.clear()
    },
    size() {
      return entries.size
    },
  }
}

/**
 * `hashPluginTree` with at most one extra attempt, and only for a transient raw fs
 * read error on a path inside an `app.asar` archive. Every other tree keeps a single
 * attempt, and the second failure is rethrown unchanged so the caller still fails
 * closed with the real error.
 */
export async function hashPluginTreeWithRetry(dir, limits, { hash = null, delayMs = 50, cache = null, bypassCache = false } = {}) {
  const run = hash ?? (cache ? (d, l) => cache.getOrHash(d, l, { bypassCache }) : hashPluginTree)
  try {
    return await run(dir, limits)
  } catch (error) {
    if (!isAsarPath(dir) || !isTransientHashReadError(error)) throw error
    await new Promise((resolvePromise) => { setTimeout(resolvePromise, delayMs) })
    return run(dir, limits)
  }
}

/**
 * Resolve the on-disk directory a locally installed plugin spec points at, or null
 * when the spec is not a local path (registry name, git address, URL). Mirrors the
 * documented pnpm forms (`file:` / `link:` made absolute) and plain absolute paths;
 * relative paths are never resolved because the host's working directory means
 * nothing to a browser-side install request.
 */
export function localPluginDirOf(spec) {
  if (typeof spec !== 'string' || !spec.trim()) return null
  let text = spec.trim()
  if (/^(?:file|link):/i.test(text)) {
    text = text.replace(/^(?:file|link):/i, '')
    if (text.startsWith('~')) return null
  }
  const posixAbs = text.startsWith('/')
  const winAbs = /^[A-Za-z]:[\\/]/.test(text) || text.startsWith('\\\\')
  if (!posixAbs && !winAbs) return null
  return resolve(text)
}
