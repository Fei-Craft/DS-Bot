// Automatic Doubao CLI runtime downloader and built-in QR sign-in helper for
// the built-in Douyin connector.
// Resolves the official `@bytedance/doubao-cli` release manifest (`artifacts.json`)
// from npm, downloads the platform archive directly from ByteDance's official
// CDN (`lf-flow-web-cdn.doubao.com`) with streaming SHA-256 verification,
// unpacks the full intact runtime bundle into DS Bot's managed directory,
// verifies `doubao --version`, and runs `doubao login --qr=png` to render the
// QR code right inside Settings → Connectors.
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants, createWriteStream, realpathSync } from 'node:fs'
import { chmod, lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, isAbsolute, join, relative, resolve } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { gunzipSync } from 'node:zlib'
import { launchOf, probeVersion } from '../../local-agents/discover.js'
import { buildMinimalDoubaoEnv } from './runner.js'

const execFileAsync = promisify(execFile)

export const DOUBAO_NPM_LATEST_URL = 'https://registry.npmjs.org/@bytedance/doubao-cli/latest'

const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9._-]+)?$/
const SHA256_RE = /^[a-f0-9]{64}$/i
const ROOT_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const ANSI_ESCAPE_RE = /\x1B\[[0-9;?]*[ -/]*[@-~]/g
const QR_IMAGE_LINE_RE = /^[ \t]*QR_IMAGE=([^\r\n]+)\r?\n/gm
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const FETCH_META_TIMEOUT_MS = 20_000
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000
const DOWNLOAD_STALL_TIMEOUT_MS = 30_000
const MAX_REDIRECTS = 5
const MAX_NPM_TARBALL_BYTES = 4 * 1024 * 1024
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024
const MAX_QR_BYTES = 2 * 1024 * 1024
const LOGIN_STARTUP_TIMEOUT_MS = 25_000
const LOGIN_SESSION_TIMEOUT_MS = 10 * 60_000
const MAX_LOGIN_OUTPUT_BYTES = 64 * 1024

function detectRosettaArm64() {
  try {
    return execFileSync('/usr/sbin/sysctl', ['-n', 'hw.optional.arm64'], {
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() === '1'
  } catch {
    return false
  }
}

export function doubaoPlatformKey(platform = process.platform, arch = process.arch, { isRosettaArm64 } = {}) {
  if (platform === 'darwin') {
    if (arch === 'arm64') return 'darwin-arm64'
    if (arch === 'x64') {
      const arm64 = typeof isRosettaArm64 === 'function' ? isRosettaArm64() : detectRosettaArm64()
      return arm64 ? 'darwin-arm64' : null
    }
    return null
  }
  if (platform === 'linux') {
    return arch === 'x64' ? 'linux-x64' : null
  }
  if (platform === 'win32') {
    return arch === 'x64' ? 'win32-x64' : null
  }
  return null
}

export function isAllowedRegistryUrl(raw) {
  if (typeof raw !== 'string' || raw.includes('\\')) return false
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') return false
  return parsed.origin === 'https://registry.npmjs.org'
    && parsed.pathname.startsWith('/@bytedance/doubao-cli/')
}

export function isAllowedArtifactUrl(raw) {
  if (typeof raw !== 'string' || raw.includes('\\')) return false
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') return false
  return parsed.origin === 'https://lf-flow-web-cdn.doubao.com'
    && parsed.pathname.startsWith('/obj/flow-doubao/doubao_cli/')
}

function combinedSignal(signal, timeoutMs) {
  const timer = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timer]) : timer
}

async function fetchPinned(url, isAllowed, {
  fetchImpl = fetch,
  signal,
  timeoutMs = FETCH_META_TIMEOUT_MS,
  maxRedirects = MAX_REDIRECTS,
} = {}) {
  let current = url
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (!isAllowed(current)) {
      throw new Error(`Refused to fetch Doubao CLI from disallowed URL: ${current}`)
    }
    const res = await fetchImpl(current, {
      redirect: 'manual',
      signal: combinedSignal(signal, timeoutMs),
    })
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.('location')
      try { await res.body?.cancel?.() } catch {}
      if (!location) throw new Error(`Redirect (${res.status}) missing Location header`)
      current = new URL(location, current).href
      continue
    }
    return res
  }
  throw new Error('Too many redirects while downloading Doubao CLI.')
}

async function readResponseBuffer(res, maxBytes) {
  if (!res.body) return Buffer.alloc(0)
  const chunks = []
  let total = 0
  const source = typeof res.body.getReader === 'function' ? Readable.fromWeb(res.body) : res.body
  for await (const chunk of source) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) {
      throw new Error('Doubao CLI package metadata exceeded the maximum allowed size.')
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks, total)
}

// Pure-Node POSIX USTAR tar reader for extracting `package/artifacts.json` from
// the tiny `@bytedance/doubao-cli` npm wrapper tarball without spawning tar.
export function extractFileFromTarGz(tgzBuffer, targetPath = 'package/artifacts.json') {
  const tar = gunzipSync(tgzBuffer)
  let offset = 0
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    // Two consecutive zero blocks mark end-of-archive.
    let allZero = true
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) { allZero = false; break }
    }
    if (allZero) break
    const nameRaw = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const prefixRaw = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')
    const fullName = (prefixRaw ? `${prefixRaw}/${nameRaw}` : nameRaw).replace(/^\.\//, '')
    const sizeText = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim()
    const size = sizeText ? Number.parseInt(sizeText, 8) : 0
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error('Invalid tar entry size in Doubao CLI package.')
    }
    const typeFlag = header[156]
    const dataStart = offset + 512
    const dataEnd = dataStart + size
    if (dataEnd > tar.length) {
      throw new Error('Truncated tar entry in Doubao CLI package.')
    }
    if ((typeFlag === 0 || typeFlag === 48) && fullName === targetPath) {
      return tar.subarray(dataStart, dataEnd)
    }
    offset = dataStart + Math.ceil(size / 512) * 512
  }
  return null
}

export async function resolveDoubaoArtifact({
  platformKey,
  registryUrl = DOUBAO_NPM_LATEST_URL,
  fetchImpl = fetch,
  signal,
} = {}) {
  if (!platformKey) {
    throw new Error('Automatic Doubao CLI install is not supported on this platform.')
  }
  const metaRes = await fetchPinned(registryUrl, isAllowedRegistryUrl, {
    fetchImpl,
    signal,
    timeoutMs: FETCH_META_TIMEOUT_MS,
  })
  if (!metaRes.ok) {
    try { await metaRes.body?.cancel?.() } catch {}
    throw new Error(`HTTP ${metaRes.status} looking up latest Doubao CLI release.`)
  }
  const meta = await metaRes.json()
  const tarballUrl = meta?.dist?.tarball
  if (typeof tarballUrl !== 'string' || !isAllowedRegistryUrl(tarballUrl)) {
    throw new Error('Invalid tarball URL in @bytedance/doubao-cli metadata.')
  }
  const tgzRes = await fetchPinned(tarballUrl, isAllowedRegistryUrl, {
    fetchImpl,
    signal,
    timeoutMs: FETCH_META_TIMEOUT_MS,
  })
  if (!tgzRes.ok) {
    try { await tgzRes.body?.cancel?.() } catch {}
    throw new Error(`HTTP ${tgzRes.status} downloading Doubao CLI release manifest.`)
  }
  const tgzBuffer = await readResponseBuffer(tgzRes, MAX_NPM_TARBALL_BYTES)
  const rawArtifacts = extractFileFromTarGz(tgzBuffer, 'package/artifacts.json')
  if (!rawArtifacts) {
    throw new Error('Doubao CLI npm package did not include artifacts.json.')
  }
  const manifest = JSON.parse(rawArtifacts.toString('utf8'))
  const version = typeof manifest?.version === 'string' ? manifest.version.trim() : ''
  if (!VERSION_RE.test(version)) {
    throw new Error('Invalid version in Doubao CLI release manifest.')
  }
  const entry = manifest?.platforms?.[platformKey]
  if (!entry || typeof entry !== 'object') {
    throw new Error(`Doubao CLI ${version} has no binary package for ${platformKey}.`)
  }
  if (typeof entry.url !== 'string' || !isAllowedArtifactUrl(entry.url)) {
    throw new Error('Disallowed download URL in Doubao CLI release manifest.')
  }
  if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) {
    throw new Error('Missing or invalid SHA-256 checksum in Doubao CLI release manifest.')
  }
  if (typeof entry.root !== 'string' || !ROOT_SEGMENT_RE.test(entry.root)) {
    throw new Error('Invalid archive root directory in Doubao CLI release manifest.')
  }
  return {
    version,
    url: entry.url,
    sha256: entry.sha256.toLowerCase(),
    root: entry.root,
  }
}

async function streamDownloadAndHash(url, outPath, {
  version,
  expectedSha256,
  fetchImpl = fetch,
  signal,
  onProgress,
  maxArchiveBytes = MAX_ARCHIVE_BYTES,
  stallTimeoutMs = DOWNLOAD_STALL_TIMEOUT_MS,
  downloadTimeoutMs = DOWNLOAD_TIMEOUT_MS,
} = {}) {
  const stallController = new AbortController()
  let stallTimer = null
  const resetStall = () => {
    if (stallTimer) clearTimeout(stallTimer)
    stallTimer = setTimeout(() => stallController.abort(new Error('Download stalled while fetching Doubao CLI.')), stallTimeoutMs)
    stallTimer.unref?.()
  }
  const reqSignal = signal
    ? AbortSignal.any([signal, stallController.signal, AbortSignal.timeout(downloadTimeoutMs)])
    : AbortSignal.any([stallController.signal, AbortSignal.timeout(downloadTimeoutMs)])

  try {
    resetStall()
    const res = await fetchPinned(url, isAllowedArtifactUrl, { fetchImpl, signal: reqSignal, timeoutMs: downloadTimeoutMs })
    if (!res.ok) {
      try { await res.body?.cancel?.() } catch {}
      throw new Error(`HTTP ${res.status} downloading Doubao CLI`)
    }
    if (!res.body) throw new Error('Empty response body while downloading Doubao CLI')

    const headerLen = Number(res.headers?.get?.('content-length') ?? 0)
    const totalBytes = Number.isFinite(headerLen) && headerLen > 0 ? headerLen : null
    if (totalBytes !== null && totalBytes > maxArchiveBytes) {
      try { await res.body?.cancel?.() } catch {}
      throw new Error('Doubao CLI download exceeded the maximum allowed size.')
    }

    const hash = createHash('sha256')
    let downloadedBytes = 0
    let lastEmitAt = 0
    let lastPercent = -1
    const emit = (force = false) => {
      if (typeof onProgress !== 'function') return
      const now = Date.now()
      const percent = totalBytes ? Math.min(99, Math.floor((downloadedBytes / totalBytes) * 100)) : null
      if (!force && now - lastEmitAt < 250 && (percent === null || percent - lastPercent < 2)) return
      lastEmitAt = now
      if (percent !== null) lastPercent = percent
      onProgress({ phase: 'downloading', version, downloadedBytes, totalBytes, percent })
    }
    emit(true)

    const meterAndHash = new Transform({
      transform(chunk, _enc, cb) {
        resetStall()
        downloadedBytes += chunk.length
        if (downloadedBytes > maxArchiveBytes) {
          cb(new Error('Doubao CLI download exceeded the maximum allowed size.'))
          return
        }
        hash.update(chunk)
        emit(false)
        cb(null, chunk)
      },
    })

    const source = typeof res.body.getReader === 'function' ? Readable.fromWeb(res.body) : res.body
    const sink = createWriteStream(outPath, { mode: 0o600 })
    await pipeline([source, meterAndHash, sink], { signal: reqSignal })

    const actualSha256 = hash.digest('hex').toLowerCase()
    if (expectedSha256 && actualSha256 !== expectedSha256.toLowerCase()) {
      throw new Error('Doubao CLI download failed SHA-256 checksum verification.')
    }
    return { downloadedBytes, sha256: actualSha256 }
  } catch (error) {
    if (signal?.aborted) {
      throw Object.assign(new Error('Doubao CLI installation was canceled.'), { code: 'douyin/aborted' })
    }
    throw error
  } finally {
    if (stallTimer) clearTimeout(stallTimer)
  }
}

async function defaultExtractArchive(archivePath, destDir, { platform = process.platform, signal } = {}) {
  if (platform === 'win32' && archivePath.toLowerCase().endsWith('.zip')) {
    await execFileAsync('tar', ['-xf', archivePath, '-C', destDir], {
      signal,
      windowsHide: true,
      timeout: 120_000,
    })
    return
  }
  const args = platform === 'win32'
    ? ['-xzf', archivePath, '-C', destDir]
    : ['-xzf', archivePath, '-C', destDir, '--no-same-owner']
  await execFileAsync('tar', args, {
    signal,
    windowsHide: true,
    timeout: 120_000,
  })
}

async function replaceDirectorySafe(srcDir, destDir, { assertWritable } = {}) {
  const backup = `${destDir}.old-${process.pid}-${randomUUID()}`
  let backedUp = false
  try {
    await rename(destDir, backup)
    backedUp = true
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  try {
    // Re-verify write lease right before the final atomic publish rename;
    // if lease was lost after backing up the old dir, catch restores backup.
    assertWritable?.()
    await rename(srcDir, destDir)
  } catch (error) {
    if (backedUp) {
      await rename(backup, destDir).catch(() => {})
    }
    throw error
  }
  if (backedUp) {
    await rm(backup, { recursive: true, force: true }).catch(() => {})
  }
}

// Recursively validates every extracted entry in the bundle directory:
// forbids symlinks, out-of-tree paths, or special files anywhere in the tree.
async function validateExtractedTree(rootDir, maxEntries = 2000) {
  let count = 0
  const stack = [rootDir]
  while (stack.length > 0) {
    const dir = stack.pop()
    const entries = await readdir(dir)
    for (const name of entries) {
      count += 1
      if (count > maxEntries) {
        throw new Error('Downloaded Doubao CLI archive exceeded maximum file count.')
      }
      if (name === '.' || name === '..') continue
      const fullPath = join(dir, name)
      const rel = relative(rootDir, fullPath)
      if (rel.startsWith('..') || isAbsolute(rel)) {
        throw new Error('Downloaded Doubao CLI archive contained an out-of-tree path.')
      }
      const info = await lstat(fullPath)
      if (info.isSymbolicLink()) {
        throw new Error(`Downloaded Doubao CLI archive contained a disallowed symlink: ${rel}`)
      }
      if (info.isDirectory()) {
        stack.push(fullPath)
      } else if (!info.isFile()) {
        throw new Error(`Downloaded Doubao CLI archive contained an unsupported file type: ${rel}`)
      }
    }
  }
}

export async function installDoubaoCli({
  installDir,
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  registryUrl = DOUBAO_NPM_LATEST_URL,
  fetchImpl = fetch,
  probeVersionFn = probeVersion,
  extractArchiveFn = defaultExtractArchive,
  assertWritable,
  onProgress,
  signal,
  isRosettaArm64,
  maxArchiveBytes = MAX_ARCHIVE_BYTES,
} = {}) {
  if (signal?.aborted) {
    throw Object.assign(new Error('Doubao CLI installation was canceled.'), { code: 'douyin/aborted' })
  }
  if (typeof installDir !== 'string' || installDir.trim() === '') {
    throw new Error('Doubao CLI installer requires an install directory.')
  }
  assertWritable?.()
  const platformKey = doubaoPlatformKey(platform, arch, { isRosettaArm64 })
  if (!platformKey) {
    throw new Error(`Automatic Doubao CLI install is not supported on ${platform}/${arch} (official builds support macOS ARM64, Linux x64, and Windows x64).`)
  }

  await mkdir(installDir, { recursive: true, mode: 0o700 })
  onProgress?.({ phase: 'downloading', version: null, downloadedBytes: 0, totalBytes: null, percent: 0 })

  const artifact = await resolveDoubaoArtifact({ platformKey, registryUrl, fetchImpl, signal })
  if (signal?.aborted) {
    throw Object.assign(new Error('Doubao CLI installation was canceled.'), { code: 'douyin/aborted' })
  }

  const archiveExt = artifact.url.toLowerCase().endsWith('.zip') ? '.zip' : '.tar.gz'
  const tmpId = `${process.pid}-${randomUUID()}`
  const archivePath = join(installDir, `.download-${tmpId}${archiveExt}`)
  const stagingDir = join(installDir, `.staging-${tmpId}`)
  const currentDir = join(installDir, 'current')
  const isWin = platform === 'win32'
  const exeName = isWin ? 'doubao.exe' : 'doubao'

  try {
    const { downloadedBytes } = await streamDownloadAndHash(artifact.url, archivePath, {
      version: artifact.version,
      expectedSha256: artifact.sha256,
      fetchImpl,
      signal,
      onProgress,
      maxArchiveBytes,
    })

    onProgress?.({ phase: 'verifying', version: artifact.version, downloadedBytes, totalBytes: downloadedBytes, percent: 100 })
    assertWritable?.()
    await mkdir(stagingDir, { recursive: true, mode: 0o700 })
    await extractArchiveFn(archivePath, stagingDir, { platform, signal })
    if (signal?.aborted) {
      throw Object.assign(new Error('Doubao CLI installation was canceled.'), { code: 'douyin/aborted' })
    }

    const bundleDir = join(stagingDir, artifact.root)
    const bundleStat = await lstat(bundleDir).catch(() => null)
    if (!bundleStat || !bundleStat.isDirectory() || bundleStat.isSymbolicLink()) {
      throw new Error('Downloaded Doubao CLI archive had an unexpected layout.')
    }
    await validateExtractedTree(bundleDir)
    const stagedBin = join(bundleDir, exeName)
    const binStat = await lstat(stagedBin).catch(() => null)
    if (!binStat || !binStat.isFile() || binStat.isSymbolicLink() || binStat.size === 0) {
      throw new Error('Downloaded Doubao CLI binary is missing or invalid.')
    }
    if (!isWin) {
      await chmod(stagedBin, 0o755)
    }

    const childEnv = buildMinimalDoubaoEnv(env)
    const verified = await probeVersionFn(stagedBin, ['--version'], childEnv, { signal })
    if (signal?.aborted) {
      throw Object.assign(new Error('Doubao CLI installation was canceled.'), { code: 'douyin/aborted' })
    }
    if (verified && typeof verified === 'object' && verified.ok === false) {
      throw new Error('Downloaded Doubao CLI binary failed verification.')
    }

    // Re-verify host write lease right before committing into `<bot-home>/connectors/`.
    assertWritable?.()
    await replaceDirectorySafe(bundleDir, currentDir, { assertWritable })

    const detectedVersion = typeof verified === 'string'
      ? verified.trim()
      : (typeof verified?.version === 'string' && verified.version.trim() !== '' ? verified.version.trim() : artifact.version)
    return {
      executable: join(currentDir, exeName),
      version: detectedVersion || artifact.version,
    }
  } finally {
    await rm(archivePath, { force: true }).catch(() => {})
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
  }
}

function killLoginChild(child, platform = process.platform, spawnImpl = spawn) {
  if (!child || child.exitCode != null || child.signalCode != null) return
  const pid = child.pid
  if (platform === 'win32') {
    if (Number.isSafeInteger(pid) && pid > 0) {
      try {
        const killer = spawnImpl('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
        killer?.once?.('error', () => { try { child.kill() } catch {} })
        killer?.unref?.()
        return
      } catch { /* fall through */ }
    }
    try { child.kill() } catch {}
    return
  }
  const send = (sig) => {
    if (child.exitCode != null || child.signalCode != null) return
    if (Number.isSafeInteger(pid) && pid > 1) {
      try { process.kill(-pid, sig); return } catch {}
    }
    try { child.kill(sig) } catch {}
  }
  send('SIGTERM')
  const escalate = setTimeout(() => send('SIGKILL'), 1_000)
  escalate.unref?.()
  child.once?.('close', () => clearTimeout(escalate))
}

export function parseDoubaoQrLine(rawText) {
  const clean = String(rawText ?? '').replace(ANSI_ESCAPE_RE, '')
  let found = null
  for (const match of clean.matchAll(QR_IMAGE_LINE_RE)) {
    const value = match[1]?.trim() ?? ''
    if (value !== '') found = value
  }
  return found
}

// Matches the UN-RESOLVED input path directly against each allowed root (both
// as given and realpath-resolved, e.g. /var/folders vs /private/var/folders on
// macOS) without calling realpath on the target file, so parent symlinks inside
// the allowed root stay visible to `assertNoSymlinkComponents`.
function matchAllowedRootRaw(resolvedFile, allowedDirs) {
  const candidates = []
  const seen = new Set()
  for (const dir of allowedDirs) {
    const abs = resolve(dir)
    if (!seen.has(abs)) { seen.add(abs); candidates.push(abs) }
    try {
      const real = realpathSync(abs)
      if (!seen.has(real)) { seen.add(real); candidates.push(real) }
    } catch { /* ignore nonexistent allowed root */ }
  }
  // Prefer the longest matching root so more specific roots win.
  candidates.sort((a, b) => b.length - a.length)
  for (const root of candidates) {
    const rel = relative(root, resolvedFile)
    if (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)) {
      return { root, rel }
    }
  }
  return null
}

async function assertNoSymlinkComponents(root, rel) {
  const parts = rel.split(/[/\\]/).filter(Boolean)
  let current = root
  for (const part of parts) {
    current = join(current, part)
    const info = await lstat(current)
    if (info.isSymbolicLink()) {
      throw new Error('Doubao CLI QR image path contains a symlink component.')
    }
  }
}

function defaultAllowedQrDirs(platform = process.platform) {
  const dirs = [tmpdir()]
  if (platform === 'darwin') dirs.push('/var/folders', '/private/var/folders', '/tmp', '/private/tmp')
  else if (platform !== 'win32') dirs.push('/tmp')
  return dirs
}

export async function readQrImageAsDataUrl(filePath, {
  maxBytes = MAX_QR_BYTES,
  allowedDirs = defaultAllowedQrDirs(),
} = {}) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new Error('Doubao CLI did not provide a QR code image path.')
  }
  const trimmed = filePath.trim()
  if (!isAbsolute(trimmed)) {
    throw new Error('Doubao CLI QR image path must be absolute.')
  }
  if (extname(trimmed).toLowerCase() !== '.png') {
    throw new Error('Doubao CLI QR image must be a PNG file.')
  }
  const resolved = resolve(trimmed)
  const matched = matchAllowedRootRaw(resolved, allowedDirs)
  if (!matched) {
    throw new Error('Doubao CLI QR image must reside inside the system temporary directory.')
  }
  // Walk EVERY component of the un-resolved path below the allowed root before
  // opening so any parent or leaf symlink is rejected, and capture pre-open identity.
  await assertNoSymlinkComponents(matched.root, matched.rel)
  const leafInfo = await lstat(resolved)
  if (!leafInfo.isFile() || leafInfo.isSymbolicLink()) {
    throw new Error('Doubao CLI QR image path is not a regular file.')
  }

  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)
  const fh = await open(resolved, openFlags)
  try {
    const st = await fh.stat()
    if (!st.isFile() || st.size === 0 || st.size > maxBytes) {
      throw new Error('Doubao CLI QR image size is out of bounds.')
    }
    if (st.dev !== leafInfo.dev || st.ino !== leafInfo.ino) {
      throw new Error('Doubao CLI QR image changed while being opened.')
    }
    await assertNoSymlinkComponents(matched.root, matched.rel)
    const postInfo = await lstat(resolved)
    if (!postInfo.isFile() || postInfo.isSymbolicLink() || postInfo.dev !== st.dev || postInfo.ino !== st.ino) {
      throw new Error('Doubao CLI QR image changed while being opened.')
    }
    const buf = Buffer.allocUnsafe(st.size)
    let offset = 0
    while (offset < st.size) {
      const { bytesRead } = await fh.read(buf, offset, st.size - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    const slice = buf.subarray(0, offset)
    if (slice.length < PNG_MAGIC.length || !slice.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
      throw new Error('Doubao CLI QR image is not a valid PNG.')
    }
    return `data:image/png;base64,${slice.toString('base64')}`
  } finally {
    await fh.close().catch(() => {})
  }
}

export function startDoubaoLogin({
  executable,
  platform = process.platform,
  env = process.env,
  signal,
  spawnImpl = spawn,
  launch = launchOf,
  readQrFn = readQrImageAsDataUrl,
  onQrUpdate,
  startupTimeoutMs = LOGIN_STARTUP_TIMEOUT_MS,
  loginTimeoutMs = LOGIN_SESSION_TIMEOUT_MS,
} = {}) {
  if (!executable) {
    return Promise.reject(new Error('Doubao CLI is not installed.'))
  }
  if (signal?.aborted) {
    return Promise.reject(Object.assign(new Error('Doubao CLI sign-in was canceled.'), { code: 'douyin/aborted' }))
  }

  return new Promise((resolveReady, rejectReady) => {
    let resolved = false
    let canceled = false
    let settledDone = false
    let buffer = ''
    let lastQrPath = ''
    let readingQr = false
    let child
    let startupTimer = null
    let sessionTimer = null
    let resolveDone

    const done = new Promise((resolve) => { resolveDone = resolve })
    const finishDone = (payload) => {
      if (settledDone) return
      settledDone = true
      if (startupTimer) clearTimeout(startupTimer)
      if (sessionTimer) clearTimeout(sessionTimer)
      signal?.removeEventListener('abort', onAbort)
      resolveDone(payload)
    }

    const cancel = () => {
      if (canceled) return
      canceled = true
      killLoginChild(child, platform, spawnImpl)
      if (!resolved) {
        resolved = true
        rejectReady(Object.assign(new Error('Doubao CLI sign-in was canceled.'), { code: 'douyin/aborted' }))
      }
      finishDone({ ok: false, canceled: true, code: null, stderr: '' })
    }

    const onAbort = () => cancel()
    signal?.addEventListener('abort', onAbort, { once: true })

    let resolvedLaunch
    try {
      resolvedLaunch = launch(executable, ['login', '--qr=png'], { platform })
    } catch (error) {
      signal?.removeEventListener('abort', onAbort)
      rejectReady(error)
      finishDone({ ok: false, canceled: false, code: null, stderr: error?.message ?? String(error) })
      return
    }

    const childEnv = buildMinimalDoubaoEnv(env)
    try {
      child = spawnImpl(resolvedLaunch.file, resolvedLaunch.args, {
        ...resolvedLaunch.options,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: platform !== 'win32',
        windowsHide: true,
      })
    } catch (error) {
      signal?.removeEventListener('abort', onAbort)
      rejectReady(error)
      finishDone({ ok: false, canceled: false, code: null, stderr: error?.message ?? String(error) })
      return
    }

    const inspect = (chunk) => {
      if (buffer.length < MAX_LOGIN_OUTPUT_BYTES) {
        buffer += String(chunk ?? '').slice(0, MAX_LOGIN_OUTPUT_BYTES - buffer.length)
      }
      const qrPath = parseDoubaoQrLine(buffer)
      if (!qrPath || qrPath === lastQrPath || readingQr || canceled) return
      lastQrPath = qrPath
      readingQr = true
      void Promise.resolve(readQrFn(qrPath)).then(
        (qrDataUrl) => {
          readingQr = false
          if (canceled || settledDone) return
          if (!resolved) {
            resolved = true
            if (startupTimer) { clearTimeout(startupTimer); startupTimer = null }
            resolveReady({ qrDataUrl, cancel, done })
          } else {
            onQrUpdate?.(qrDataUrl)
          }
        },
        (error) => {
          readingQr = false
          if (!resolved && !canceled) {
            resolved = true
            killLoginChild(child, platform, spawnImpl)
            rejectReady(error)
            finishDone({ ok: false, canceled: false, code: null, stderr: error?.message ?? String(error) })
          }
        },
      )
    }

    child.stdout?.on('data', inspect)
    child.stderr?.on('data', inspect)

    startupTimer = setTimeout(() => {
      if (resolved) return
      resolved = true
      killLoginChild(child, platform, spawnImpl)
      const err = new Error('Timed out waiting for Doubao CLI QR code.')
      rejectReady(err)
      finishDone({ ok: false, canceled: false, code: null, stderr: buffer.trim() || err.message })
    }, startupTimeoutMs)
    startupTimer.unref?.()

    sessionTimer = setTimeout(() => {
      killLoginChild(child, platform, spawnImpl)
      const err = new Error('Doubao CLI sign-in timed out.')
      if (!resolved) {
        resolved = true
        rejectReady(err)
      }
      finishDone({ ok: false, canceled: false, code: null, stderr: err.message })
    }, loginTimeoutMs)
    sessionTimer.unref?.()

    child.once('error', (error) => {
      if (!resolved) {
        resolved = true
        rejectReady(error)
      }
      finishDone({ ok: false, canceled, code: null, stderr: error?.message ?? String(error) })
    })

    child.once('close', (code) => {
      const cleanOut = buffer.replace(ANSI_ESCAPE_RE, '').trim()
      if (!resolved) {
        resolved = true
        if (canceled) {
          rejectReady(Object.assign(new Error('Doubao CLI sign-in was canceled.'), { code: 'douyin/aborted' }))
        } else if (code === 0) {
          // CLI already had a valid session and exited 0 immediately.
          resolveReady({ alreadySignedIn: true, cancel, done })
        } else {
          rejectReady(new Error(cleanOut || `Doubao CLI sign-in failed (exit code ${code ?? 'unknown'}).`))
        }
      }
      finishDone({ ok: code === 0 && !canceled, canceled, code, stderr: cleanOut })
    })
  })
}
