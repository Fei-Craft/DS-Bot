// Backup storage targets: Local folder, WebDAV (compatible with Nutstore), and S3-compatible HTTP.
// Remote credentials are stored in secrets.json via the host secrets vault, never in plain-text config.
import { createHash, createHmac } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { access, chmod, constants as fsConstants, copyFile, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { replaceFile, writeFileFlushed } from './files.js'
import { expandHome } from './folders.js'
import { BACKUP_ARCHIVE_PREFIX } from './backup.js'

export const DEFAULT_CONTROL_TIMEOUT_MS = 30_000
export const DEFAULT_TRANSFER_TIMEOUT_MS = 10 * 60_000
const MAX_S3_LIST_PAGES = 100

export const BACKUP_SECRET_NAMES = Object.freeze({
  webdavPassword: 'DS_BOT_BACKUP_WEBDAV_PASSWORD',
  s3AccessKey: 'DS_BOT_BACKUP_S3_ACCESS_KEY',
  s3SecretKey: 'DS_BOT_BACKUP_S3_SECRET_KEY',
})

const isBackupArchiveName = name => typeof name === 'string'
  && name.startsWith(BACKUP_ARCHIVE_PREFIX)
  && name.endsWith('.zip')

function isSafeArchiveFilename(filename) {
  return isBackupArchiveName(filename)
    && !filename.includes('/')
    && !filename.includes('\\')
    && !filename.includes('\0')
    && !filename.includes('..')
    && basename(filename) === filename
}

function assertSafeArchiveFilename(filename) {
  if (!isSafeArchiveFilename(filename)) {
    throw new Error(`Invalid backup archive filename: ${String(filename)}`)
  }
}

function encodeRfc3986(str) {
  return encodeURIComponent(String(str)).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

function compareAscii(a, b) {
  return a < b ? -1 : (a > b ? 1 : 0)
}

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex')
}

async function sha256FileHex(filePath) {
  const hash = createHash('sha256')
  const stream = createReadStream(filePath)
  for await (const chunk of stream) {
    hash.update(chunk)
  }
  return hash.digest('hex')
}

function hmacSha256(key, data) {
  return createHmac('sha256', key).update(data).digest()
}

function encodeUriPath(pathStr) {
  return pathStr
    .split('/')
    .map(segment => encodeRfc3986(segment))
    .join('/')
}

const XML_NAMED_ENTITIES = {
  quot: '"',
  apos: '\'',
  lt: '<',
  gt: '>',
  amp: '&',
}

function isValidXmlCodePoint(cp) {
  return cp === 0x9
    || cp === 0xa
    || cp === 0xd
    || (cp >= 0x20 && cp <= 0xd7ff)
    || (cp >= 0xe000 && cp <= 0xfffd)
    || (cp >= 0x10000 && cp <= 0x10ffff)
}

function decodeXmlEntities(text) {
  return String(text ?? '').replace(/&(?:(quot|apos|lt|gt|amp)|#x([0-9a-f]+)|#(\d+));/gi, (match, named, hex, dec) => {
    if (named) {
      return XML_NAMED_ENTITIES[named.toLowerCase()] ?? match
    }
    const cp = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10)
    if (!Number.isInteger(cp) || !isValidXmlCodePoint(cp)) {
      return match
    }
    return String.fromCodePoint(cp)
  })
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs = DEFAULT_CONTROL_TIMEOUT_MS) {
  const signal = init?.signal ?? (typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined)
  return await fetchImpl(url, { ...init, ...(signal ? { signal } : {}) })
}

async function fetchNoCrossOriginRedirect(fetchImpl, url, init, label, { allowSameOriginRedirect = true, timeoutMs = DEFAULT_CONTROL_TIMEOUT_MS } = {}) {
  const initialOrigin = new URL(url).origin
  let currentUrl = url
  for (let hops = 0; hops <= 3; hops += 1) {
    const res = await fetchWithTimeout(fetchImpl, currentUrl, { ...init, redirect: 'manual' }, timeoutMs)
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.('location') ?? ''
      try {
        await res.body?.cancel?.()
      } catch {
        // Best-effort cancellation of intermediate redirect response body.
      }
      if (!allowSameOriginRedirect) {
        throw new Error(`${label} failed: unexpected redirect (HTTP ${res.status}${location ? ` -> ${location}` : ''}); check endpoint and region`)
      }
      if (!location) {
        throw new Error(`${label} failed: unexpected redirect (HTTP ${res.status})`)
      }
      let nextUrl
      try {
        nextUrl = new URL(location, currentUrl)
      } catch {
        throw new Error(`${label} failed: invalid redirect location`)
      }
      if (nextUrl.origin !== initialOrigin) {
        throw new Error(`${label} blocked cross-origin redirect to ${nextUrl.origin}`)
      }
      if (hops === 3) {
        throw new Error(`${label} failed: too many redirects`)
      }
      currentUrl = nextUrl.toString()
      continue
    }
    return res
  }
}

/**
 * Prune oldest backup archives beyond `maxBackups` (0 = keep all).
 * Returns the list of pruned filenames.
 */
export async function pruneRetention({ list, remove, maxBackups }) {
  const limit = Number(maxBackups)
  if (!Number.isInteger(limit) || limit <= 0) return []
  const items = await list()
  // Sort newest first by filename (ISO UTC timestamp) or mtime.
  const sorted = [...items].sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0) || b.name.localeCompare(a.name))
  const toDelete = sorted.slice(limit)
  const pruned = []
  for (const item of toDelete) {
    await remove(item.name)
    pruned.push(item.name)
  }
  return pruned
}

// --- Local folder target ---

export function createLocalTarget({ dir }) {
  if (typeof dir !== 'string' || dir.trim() === '') {
    throw new Error('Local backup folder path is required')
  }
  const root = resolve(expandHome(dir.trim()))
  const resolveArchivePath = (filename) => {
    assertSafeArchiveFilename(filename)
    const dest = resolve(root, filename)
    if (dirname(dest) !== root) {
      throw new Error(`Backup archive path escapes target folder: ${filename}`)
    }
    return dest
  }
  return {
    type: 'local',
    async test() {
      await mkdir(root, { recursive: true })
      await access(root, fsConstants.W_OK | fsConstants.R_OK)
      return { ok: true, detail: root }
    },
    async upload(filename, buffer) {
      await mkdir(root, { recursive: true })
      const dest = resolveArchivePath(filename)
      const temp = `${dest}.${process.pid}.${Date.now()}.tmp`
      try {
        await writeFileFlushed(temp, buffer, { mode: 0o600 })
        await replaceFile(temp, dest)
      } catch (err) {
        await rm(temp, { force: true }).catch(() => {})
        throw err
      }
      return { location: dest, sizeBytes: buffer.length }
    },
    async uploadFile(filename, srcPath) {
      await mkdir(root, { recursive: true })
      const dest = resolveArchivePath(filename)
      const temp = `${dest}.${process.pid}.${Date.now()}.tmp`
      try {
        await copyFile(srcPath, temp)
        await chmod(temp, 0o600).catch(() => {})
        await replaceFile(temp, dest)
      } catch (err) {
        await rm(temp, { force: true }).catch(() => {})
        throw err
      }
      const st = await stat(dest)
      return { location: dest, sizeBytes: st.size }
    },
    async list() {
      if (!existsSync(root)) return []
      const names = await readdir(root)
      const out = []
      for (const name of names) {
        if (!isSafeArchiveFilename(name)) continue
        const full = join(root, name)
        const st = await stat(full).catch(() => null)
        if (!st || !st.isFile()) continue
        out.push({ name, sizeBytes: st.size, mtimeMs: st.mtimeMs, location: full })
      }
      return out.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name))
    },
    async download(filename) {
      const dest = resolveArchivePath(filename)
      return await readFile(dest)
    },
    async remove(filename) {
      const dest = resolveArchivePath(filename)
      await rm(dest, { force: true })
    },
  }
}

// --- WebDAV target (standard WebDAV, including Nutstore) ---

function webdavHeaders(username, password, extra = {}) {
  const headers = { ...extra }
  if (username || password) {
    const token = Buffer.from(`${username ?? ''}:${password ?? ''}`, 'utf8').toString('base64')
    headers.Authorization = `Basic ${token}`
  }
  return headers
}

function parseWebdavPropfind(xmlText) {
  const out = []
  const responseRe = /<(?:\w+:)?response\b[^>]*>([\s\S]*?)<\/(?:\w+:)?response>/gi
  let match
  while ((match = responseRe.exec(xmlText)) !== null) {
    const block = match[1]
    const hrefMatch = /<(?:\w+:)?href\b[^>]*>([^<]+)<\/(?:\w+:)?href>/i.exec(block)
    if (!hrefMatch) continue
    const rawHref = decodeXmlEntities(hrefMatch[1].trim())
    let decodedHref
    try {
      decodedHref = decodeURIComponent(rawHref)
    } catch {
      decodedHref = rawHref
    }
    decodedHref = decodedHref.replace(/\/+$/, '')
    const name = decodedHref.split('/').pop() ?? ''
    if (!isSafeArchiveFilename(name)) continue
    const sizeMatch = /<(?:\w+:)?getcontentlength\b[^>]*>(\d+)<\/(?:\w+:)?getcontentlength>/i.exec(block)
    const modMatch = /<(?:\w+:)?getlastmodified\b[^>]*>([^<]+)<\/(?:\w+:)?getlastmodified>/i.exec(block)
    const sizeBytes = sizeMatch ? Number(sizeMatch[1]) : 0
    const mtimeMs = modMatch ? Date.parse(modMatch[1].trim()) || 0 : 0
    out.push({ name, sizeBytes, mtimeMs })
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name))
}

export function createWebdavTarget({
  url,
  username = '',
  password = '',
  fetchImpl = fetch,
  timeoutMs = DEFAULT_CONTROL_TIMEOUT_MS,
  transferTimeoutMs = DEFAULT_TRANSFER_TIMEOUT_MS,
}) {
  if (typeof url !== 'string' || url.trim() === '') {
    throw new Error('WebDAV server URL is required')
  }
  const baseUrl = url.trim().replace(/\/+$/, '')
  let parsedUrl
  try {
    parsedUrl = new URL(baseUrl)
  } catch {
    throw new Error('Invalid WebDAV server URL')
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('WebDAV server URL must use http:// or https://')
  }
  if (parsedUrl.username || parsedUrl.password) {
    throw new Error('WebDAV server URL must not contain embedded credentials; store them in Secrets instead')
  }

  const ensureCollection = async (dirUrl) => {
    const cleanDir = dirUrl.replace(/\/+$/, '')
    const parsedDir = new URL(cleanDir)
    if (!parsedDir.pathname || parsedDir.pathname === '/') return
    const res = await fetchNoCrossOriginRedirect(fetchImpl, `${cleanDir}/`, {
      method: 'MKCOL',
      headers: webdavHeaders(username, password),
    }, 'WebDAV MKCOL', { timeoutMs })
    if (res.ok || res.status === 201 || res.status === 405) return
    if (res.status === 409) {
      const parentPath = parsedDir.pathname.replace(/\/[^/]+$/, '')
      if (parentPath && parentPath !== parsedDir.pathname) {
        await ensureCollection(`${parsedDir.origin}${parentPath}`)
        const retry = await fetchNoCrossOriginRedirect(fetchImpl, `${cleanDir}/`, {
          method: 'MKCOL',
          headers: webdavHeaders(username, password),
        }, 'WebDAV MKCOL', { timeoutMs })
        if (retry.ok || retry.status === 201 || retry.status === 405) return
        throw new Error(`WebDAV MKCOL failed (HTTP ${retry.status})`)
      }
    }
    throw new Error(`WebDAV MKCOL failed (HTTP ${res.status})`)
  }

  return {
    type: 'webdav',
    async test() {
      let res = await fetchNoCrossOriginRedirect(fetchImpl, `${baseUrl}/`, {
        method: 'PROPFIND',
        headers: webdavHeaders(username, password, { Depth: '0' }),
      }, 'WebDAV connection', { timeoutMs })
      if (res.status === 404) {
        await ensureCollection(baseUrl)
        res = await fetchNoCrossOriginRedirect(fetchImpl, `${baseUrl}/`, {
          method: 'PROPFIND',
          headers: webdavHeaders(username, password, { Depth: '0' }),
        }, 'WebDAV connection', { timeoutMs })
      }
      if (!res.ok && res.status !== 207) {
        throw new Error(`WebDAV connection failed (HTTP ${res.status})`)
      }
      return { ok: true, detail: baseUrl }
    },
    async upload(filename, buffer) {
      assertSafeArchiveFilename(filename)
      const targetUrl = `${baseUrl}/${encodeURIComponent(filename)}`
      const sendPut = () => fetchNoCrossOriginRedirect(fetchImpl, targetUrl, {
        method: 'PUT',
        headers: webdavHeaders(username, password, {
          'Content-Type': 'application/zip',
          'Content-Length': String(buffer.length),
        }),
        body: buffer,
      }, 'WebDAV upload', { timeoutMs: transferTimeoutMs })
      let res = await sendPut()
      if (res.status === 404 || res.status === 409) {
        await ensureCollection(baseUrl)
        res = await sendPut()
      }
      if (!res.ok) {
        throw new Error(`WebDAV upload failed (HTTP ${res.status})`)
      }
      return { location: targetUrl, sizeBytes: buffer.length }
    },
    async uploadFile(filename, srcPath) {
      assertSafeArchiveFilename(filename)
      const st = await stat(srcPath)
      const targetUrl = `${baseUrl}/${encodeURIComponent(filename)}`
      const sendPut = () => fetchNoCrossOriginRedirect(fetchImpl, targetUrl, {
        method: 'PUT',
        headers: webdavHeaders(username, password, {
          'Content-Type': 'application/zip',
          'Content-Length': String(st.size),
        }),
        body: createReadStream(srcPath),
        duplex: 'half',
      }, 'WebDAV upload', { allowSameOriginRedirect: false, timeoutMs: transferTimeoutMs })
      let res = await sendPut()
      if (res.status === 404 || res.status === 409) {
        await ensureCollection(baseUrl)
        res = await sendPut()
      }
      if (!res.ok) {
        throw new Error(`WebDAV upload failed (HTTP ${res.status})`)
      }
      return { location: targetUrl, sizeBytes: st.size }
    },
    async list() {
      const res = await fetchNoCrossOriginRedirect(fetchImpl, `${baseUrl}/`, {
        method: 'PROPFIND',
        headers: webdavHeaders(username, password, { Depth: '1' }),
      }, 'WebDAV list', { timeoutMs })
      if (!res.ok && res.status !== 207) {
        throw new Error(`WebDAV list failed (HTTP ${res.status})`)
      }
      const xml = await res.text()
      return parseWebdavPropfind(xml)
    },
    async download(filename) {
      assertSafeArchiveFilename(filename)
      const targetUrl = `${baseUrl}/${encodeURIComponent(filename)}`
      const res = await fetchNoCrossOriginRedirect(fetchImpl, targetUrl, {
        method: 'GET',
        headers: webdavHeaders(username, password),
      }, 'WebDAV download', { timeoutMs: transferTimeoutMs })
      if (!res.ok) {
        throw new Error(`WebDAV download failed (HTTP ${res.status})`)
      }
      return Buffer.from(await res.arrayBuffer())
    },
    async downloadToFile(filename, destPath) {
      assertSafeArchiveFilename(filename)
      const targetUrl = `${baseUrl}/${encodeURIComponent(filename)}`
      const res = await fetchNoCrossOriginRedirect(fetchImpl, targetUrl, {
        method: 'GET',
        headers: webdavHeaders(username, password),
      }, 'WebDAV download', { timeoutMs: transferTimeoutMs })
      if (!res.ok) {
        throw new Error(`WebDAV download failed (HTTP ${res.status})`)
      }
      await mkdir(dirname(destPath), { recursive: true })
      if (res.body && typeof res.body.getReader === 'function') {
        await pipeline(Readable.fromWeb(res.body), createWriteStream(destPath, { mode: 0o600 }))
      } else {
        await writeFileFlushed(destPath, Buffer.from(await res.arrayBuffer()), { mode: 0o600 })
      }
      await chmod(destPath, 0o600).catch(() => {})
      return destPath
    },
    async remove(filename) {
      assertSafeArchiveFilename(filename)
      const targetUrl = `${baseUrl}/${encodeURIComponent(filename)}`
      const res = await fetchNoCrossOriginRedirect(fetchImpl, targetUrl, {
        method: 'DELETE',
        headers: webdavHeaders(username, password),
      }, 'WebDAV delete', { timeoutMs })
      if (!res.ok && res.status !== 404) {
        throw new Error(`WebDAV delete failed (HTTP ${res.status})`)
      }
    },
  }
}

// --- S3-compatible HTTP target (AWS SigV4 via node:crypto, zero external SDK) ---

export function signAwsV4Request({
  method,
  url,
  region,
  accessKeyId,
  secretAccessKey,
  payload = Buffer.alloc(0),
  payloadHash: explicitPayloadHash = '',
  headers = {},
  now = new Date(),
}) {
  const parsed = new URL(url)
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
  const dateStamp = amzDate.slice(0, 8)
  const payloadHash = explicitPayloadHash || sha256Hex(payload)

  const canonicalHeadersMap = new Map()
  canonicalHeadersMap.set('host', parsed.host)
  canonicalHeadersMap.set('x-amz-content-sha256', payloadHash)
  canonicalHeadersMap.set('x-amz-date', amzDate)
  for (const [k, v] of Object.entries(headers)) {
    canonicalHeadersMap.set(k.toLowerCase(), String(v).trim())
  }
  const sortedKeys = [...canonicalHeadersMap.keys()].sort(compareAscii)
  const canonicalHeaders = sortedKeys.map(k => `${k}:${canonicalHeadersMap.get(k)}\n`).join('')
  const signedHeaders = sortedKeys.join(';')

  const queryPairs = [...parsed.searchParams.entries()]
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)])
    .sort((a, b) => compareAscii(a[0], b[0]) || compareAscii(a[1], b[1]))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')

  const canonicalRequest = [
    method.toUpperCase(),
    parsed.pathname || '/',
    queryPairs,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n')

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n')

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp)
  const kRegion = hmacSha256(kDate, region)
  const kService = hmacSha256(kRegion, 's3')
  const kSigning = hmacSha256(kService, 'aws4_request')
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex')

  const outHeaders = { ...headers }
  outHeaders['x-amz-content-sha256'] = payloadHash
  outHeaders['x-amz-date'] = amzDate
  outHeaders.Authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  return outHeaders
}

function parseS3ListXml(xmlText, prefix) {
  const items = []
  const itemRe = /<Contents>([\s\S]*?)<\/Contents>/gi
  let match
  while ((match = itemRe.exec(xmlText)) !== null) {
    const block = match[1]
    const keyMatch = /<Key>([^<]+)<\/Key>/i.exec(block)
    if (!keyMatch) continue
    const key = decodeXmlEntities(keyMatch[1].trim())
    if (prefix && !key.startsWith(prefix)) continue
    const name = prefix ? key.slice(prefix.length) : key
    if (!isSafeArchiveFilename(name)) continue
    const sizeMatch = /<Size>(\d+)<\/Size>/i.exec(block)
    const modMatch = /<LastModified>([^<]+)<\/LastModified>/i.exec(block)
    items.push({
      name,
      key,
      sizeBytes: sizeMatch ? Number(sizeMatch[1]) : 0,
      mtimeMs: modMatch ? Date.parse(decodeXmlEntities(modMatch[1].trim())) || 0 : 0,
    })
  }
  const truncatedMatch = /<IsTruncated>\s*([^<]+?)\s*<\/IsTruncated>/i.exec(xmlText)
  const isTruncated = truncatedMatch?.[1]?.toLowerCase() === 'true'
  const tokenMatch = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/i.exec(xmlText)
  const nextContinuationToken = isTruncated && tokenMatch ? decodeXmlEntities(tokenMatch[1].trim()) : null
  return { items, isTruncated, nextContinuationToken }
}

export function normalizeS3Prefix(prefix) {
  if (prefix === undefined || prefix === null || prefix === '') return ''
  if (typeof prefix !== 'string') {
    throw new Error('S3 prefix must be a string')
  }
  if (prefix.includes('\0') || prefix.includes('\\')) {
    throw new Error('S3 prefix contains invalid characters')
  }
  const trimmed = prefix.trim().replace(/^\/+|\/+$/g, '')
  if (trimmed === '') return ''
  const segments = trimmed.split('/')
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new Error('S3 prefix must not contain ".", "..", or empty path segments')
    }
  }
  return `${segments.join('/')}/`
}

export function createS3Target({
  endpoint,
  bucket,
  region = 'us-east-1',
  prefix = 'ds-bot/',
  accessKeyId = '',
  secretAccessKey = '',
  fetchImpl = fetch,
  timeoutMs = DEFAULT_CONTROL_TIMEOUT_MS,
  transferTimeoutMs = DEFAULT_TRANSFER_TIMEOUT_MS,
}) {
  if (typeof endpoint !== 'string' || endpoint.trim() === '') {
    throw new Error('S3 endpoint URL is required')
  }
  if (typeof bucket !== 'string' || bucket.trim() === '') {
    throw new Error('S3 bucket name is required')
  }
  if (!accessKeyId || !secretAccessKey) {
    throw new Error('S3 access key and secret key are required')
  }
  const cleanEndpoint = endpoint.trim().replace(/\/+$/, '')
  let parsedEndpoint
  try {
    parsedEndpoint = new URL(cleanEndpoint)
  } catch {
    throw new Error('Invalid S3 endpoint URL')
  }
  if (parsedEndpoint.protocol !== 'http:' && parsedEndpoint.protocol !== 'https:') {
    throw new Error('S3 endpoint URL must use http:// or https://')
  }
  if (parsedEndpoint.username || parsedEndpoint.password) {
    throw new Error('S3 endpoint URL must not contain embedded credentials; store them in Secrets instead')
  }
  const cleanBucket = bucket.trim().replace(/^\/+|\/+$/g, '')
  if (!cleanBucket || cleanBucket === '.' || cleanBucket === '..' || cleanBucket.includes('/') || cleanBucket.includes('\\') || cleanBucket.includes('\0')) {
    throw new Error('Invalid S3 bucket name')
  }
  const cleanPrefix = normalizeS3Prefix(prefix)

  const objectUrl = (filename) => {
    assertSafeArchiveFilename(filename)
    const key = `${cleanPrefix}${filename}`
    return `${cleanEndpoint}/${encodeURIComponent(cleanBucket)}/${encodeUriPath(key)}`
  }
  const listUrl = (continuationToken = null) => {
    const params = [
      ['delimiter', '/'],
      ['list-type', '2'],
    ]
    if (cleanPrefix) params.push(['prefix', cleanPrefix])
    if (continuationToken) params.push(['continuation-token', continuationToken])
    const qs = params
      .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)])
      .sort((a, b) => compareAscii(a[0], b[0]) || compareAscii(a[1], b[1]))
      .map(([k, v]) => `${k}=${v}`)
      .join('&')
    return `${cleanEndpoint}/${encodeURIComponent(cleanBucket)}?${qs}`
  }

  return {
    type: 's3',
    async test() {
      const url = listUrl()
      const headers = signAwsV4Request({ method: 'GET', url, region, accessKeyId, secretAccessKey })
      const res = await fetchNoCrossOriginRedirect(fetchImpl, url, { method: 'GET', headers }, 'S3 connection', { allowSameOriginRedirect: false, timeoutMs })
      if (!res.ok) {
        throw new Error(`S3 connection failed (HTTP ${res.status})`)
      }
      return { ok: true, detail: `${cleanEndpoint}/${cleanBucket}` }
    },
    async upload(filename, buffer) {
      const url = objectUrl(filename)
      const headers = signAwsV4Request({
        method: 'PUT',
        url,
        region,
        accessKeyId,
        secretAccessKey,
        payload: buffer,
        headers: { 'Content-Type': 'application/zip' },
      })
      const res = await fetchNoCrossOriginRedirect(fetchImpl, url, { method: 'PUT', headers, body: buffer }, 'S3 upload', { allowSameOriginRedirect: false, timeoutMs: transferTimeoutMs })
      if (!res.ok) {
        throw new Error(`S3 upload failed (HTTP ${res.status})`)
      }
      return { location: url, sizeBytes: buffer.length }
    },
    async uploadFile(filename, srcPath) {
      const url = objectUrl(filename)
      const [st, payloadHash] = await Promise.all([stat(srcPath), sha256FileHex(srcPath)])
      const headers = signAwsV4Request({
        method: 'PUT',
        url,
        region,
        accessKeyId,
        secretAccessKey,
        payloadHash,
        headers: {
          'Content-Type': 'application/zip',
          'Content-Length': String(st.size),
        },
      })
      const body = createReadStream(srcPath)
      const res = await fetchNoCrossOriginRedirect(
        fetchImpl,
        url,
        { method: 'PUT', headers, body, duplex: 'half' },
        'S3 upload',
        { allowSameOriginRedirect: false, timeoutMs: transferTimeoutMs },
      )
      if (!res.ok) {
        throw new Error(`S3 upload failed (HTTP ${res.status})`)
      }
      return { location: url, sizeBytes: st.size }
    },
    async list() {
      const all = []
      let token = null
      let truncated = false
      for (let page = 0; page < MAX_S3_LIST_PAGES; page += 1) {
        const url = listUrl(token)
        const headers = signAwsV4Request({ method: 'GET', url, region, accessKeyId, secretAccessKey })
        const res = await fetchNoCrossOriginRedirect(fetchImpl, url, { method: 'GET', headers }, 'S3 list', { allowSameOriginRedirect: false, timeoutMs })
        if (!res.ok) {
          throw new Error(`S3 list failed (HTTP ${res.status})`)
        }
        const xml = await res.text()
        const parsed = parseS3ListXml(xml, cleanPrefix)
        all.push(...parsed.items)
        if (!parsed.isTruncated) {
          truncated = false
          break
        }
        if (!parsed.nextContinuationToken) {
          throw new Error('S3 list returned IsTruncated=true without NextContinuationToken; refusing to return an incomplete backup listing')
        }
        truncated = true
        token = parsed.nextContinuationToken
      }
      if (truncated) {
        throw new Error(`S3 list truncated after ${MAX_S3_LIST_PAGES} pages; refusing to return an incomplete backup listing`)
      }
      return all.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name))
    },
    async download(filename) {
      const url = objectUrl(filename)
      const headers = signAwsV4Request({ method: 'GET', url, region, accessKeyId, secretAccessKey })
      const res = await fetchNoCrossOriginRedirect(fetchImpl, url, { method: 'GET', headers }, 'S3 download', { allowSameOriginRedirect: false, timeoutMs: transferTimeoutMs })
      if (!res.ok) {
        throw new Error(`S3 download failed (HTTP ${res.status})`)
      }
      return Buffer.from(await res.arrayBuffer())
    },
    async downloadToFile(filename, destPath) {
      const url = objectUrl(filename)
      const headers = signAwsV4Request({ method: 'GET', url, region, accessKeyId, secretAccessKey })
      const res = await fetchNoCrossOriginRedirect(fetchImpl, url, { method: 'GET', headers }, 'S3 download', { allowSameOriginRedirect: false, timeoutMs: transferTimeoutMs })
      if (!res.ok) {
        throw new Error(`S3 download failed (HTTP ${res.status})`)
      }
      await mkdir(dirname(destPath), { recursive: true })
      if (res.body && typeof res.body.getReader === 'function') {
        await pipeline(Readable.fromWeb(res.body), createWriteStream(destPath, { mode: 0o600 }))
      } else {
        await writeFileFlushed(destPath, Buffer.from(await res.arrayBuffer()), { mode: 0o600 })
      }
      await chmod(destPath, 0o600).catch(() => {})
      return destPath
    },
    async remove(filename) {
      const url = objectUrl(filename)
      const headers = signAwsV4Request({ method: 'DELETE', url, region, accessKeyId, secretAccessKey })
      const res = await fetchNoCrossOriginRedirect(fetchImpl, url, { method: 'DELETE', headers }, 'S3 delete', { allowSameOriginRedirect: false, timeoutMs })
      if (!res.ok && res.status !== 404) {
        throw new Error(`S3 delete failed (HTTP ${res.status})`)
      }
    },
  }
}

/**
 * Instantiate the active backup target from config + resolved secret values.
 */
export function buildBackupTarget(config, secrets = {}, { fetchImpl = fetch } = {}) {
  const kind = config?.target ?? 'local'
  if (kind === 'local') {
    return createLocalTarget({ dir: config?.local?.dir ?? '' })
  }
  if (kind === 'webdav') {
    return createWebdavTarget({
      url: config?.webdav?.url ?? '',
      username: config?.webdav?.username ?? '',
      password: secrets.webdavPassword ?? '',
      fetchImpl,
    })
  }
  if (kind === 's3') {
    return createS3Target({
      endpoint: config?.s3?.endpoint ?? '',
      bucket: config?.s3?.bucket ?? '',
      region: config?.s3?.region || 'us-east-1',
      prefix: config?.s3?.prefix ?? 'ds-bot/',
      accessKeyId: secrets.s3AccessKey ?? '',
      secretAccessKey: secrets.s3SecretKey ?? '',
      fetchImpl,
    })
  }
  throw new Error(`Unknown backup target "${kind}"`)
}
