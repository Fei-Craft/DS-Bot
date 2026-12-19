// Zero-dependency ZIP archive writer, reader, and verifier built on node:zlib.
// Supports STORE (0) and DEFLATE (8) entries with UTF-8 filenames (flag bit 11),
// CRC-32 integrity checks, and strict zip-slip path validation.
import { deflateRawSync, inflateRawSync } from 'node:zlib'

const LOCAL_FILE_HEADER_SIG = 0x04034b50
const CENTRAL_DIR_HEADER_SIG = 0x02014b50
const EOCD_SIG = 0x06054b50
const UTF8_FLAG = 0x0800
const METHOD_STORE = 0
const METHOD_DEFLATE = 8

// Standard IEEE 802.3 CRC-32 table.
const CRC_TABLE = new Uint32Array(256)
for (let i = 0; i < 256; i += 1) {
  let c = i
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
  }
  CRC_TABLE[i] = c >>> 0
}

export function crc32(buffer) {
  let crc = 0xffffffff
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * Normalize and validate a ZIP entry path, rejecting absolute paths, drive letters,
 * NUL bytes, and `..` traversal segments.
 */
export function normalizeZipPath(raw) {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new Error('ZIP entry path must be a non-empty string')
  }
  if (raw.includes('\0')) {
    throw new Error('ZIP entry path contains NUL byte')
  }
  const normalized = raw.replace(/\\/g, '/').replace(/^\/+/, '')
  if (raw.startsWith('/') || raw.startsWith('\\') || /^[a-zA-Z]:/.test(raw)) {
    throw new Error(`ZIP entry path must be relative: ${raw}`)
  }
  const segments = normalized.split('/').filter(s => s.length > 0 && s !== '.')
  if (segments.length === 0) {
    throw new Error(`ZIP entry path is empty: ${raw}`)
  }
  for (const seg of segments) {
    if (seg === '..') {
      throw new Error(`ZIP entry path escapes archive root: ${raw}`)
    }
  }
  return segments.join('/')
}

function dosDateTime(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date)
  const year = Math.max(1980, Math.min(2107, d.getUTCFullYear()))
  const month = d.getUTCMonth() + 1
  const day = d.getUTCDate()
  const hours = d.getUTCHours()
  const minutes = d.getUTCMinutes()
  const seconds = Math.floor(d.getUTCSeconds() / 2)
  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f)
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f)
  return { dosTime, dosDate }
}

/**
 * Build a ZIP archive Buffer from an array of `{ name: string, data: Buffer | Uint8Array | string, mtime?: Date, compress?: boolean }`.
 */
export function createZipBuffer(entries) {
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array')
  const localParts = []
  const centralParts = []
  let offset = 0
  const seen = new Set()

  for (const entry of entries) {
    const name = normalizeZipPath(entry.name)
    if (seen.has(name)) {
      throw new Error(`Duplicate ZIP entry: ${name}`)
    }
    seen.add(name)

    const rawData = typeof entry.data === 'string'
      ? Buffer.from(entry.data, 'utf8')
      : Buffer.isBuffer(entry.data)
        ? entry.data
        : Buffer.from(entry.data ?? [])
    const nameBuf = Buffer.from(name, 'utf8')
    const checksum = crc32(rawData)
    const wantCompress = entry.compress !== false && rawData.length > 32
    let method = METHOD_STORE
    let payload = rawData
    if (wantCompress) {
      const deflated = deflateRawSync(rawData, { level: 6 })
      if (deflated.length < rawData.length) {
        method = METHOD_DEFLATE
        payload = deflated
      }
    }
    const { dosTime, dosDate } = dosDateTime(entry.mtime)

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(LOCAL_FILE_HEADER_SIG, 0)
    localHeader.writeUInt16LE(20, 4) // version needed (2.0)
    localHeader.writeUInt16LE(UTF8_FLAG, 6)
    localHeader.writeUInt16LE(method, 8)
    localHeader.writeUInt16LE(dosTime, 10)
    localHeader.writeUInt16LE(dosDate, 12)
    localHeader.writeUInt32LE(checksum, 14)
    localHeader.writeUInt32LE(payload.length, 18)
    localHeader.writeUInt32LE(rawData.length, 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(0, 28) // extra length

    localParts.push(localHeader, nameBuf, payload)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(CENTRAL_DIR_HEADER_SIG, 0)
    centralHeader.writeUInt16LE(20, 4) // version made by
    centralHeader.writeUInt16LE(20, 6) // version needed
    centralHeader.writeUInt16LE(UTF8_FLAG, 8)
    centralHeader.writeUInt16LE(method, 10)
    centralHeader.writeUInt16LE(dosTime, 12)
    centralHeader.writeUInt16LE(dosDate, 14)
    centralHeader.writeUInt32LE(checksum, 16)
    centralHeader.writeUInt32LE(payload.length, 20)
    centralHeader.writeUInt32LE(rawData.length, 24)
    centralHeader.writeUInt16LE(nameBuf.length, 28)
    centralHeader.writeUInt16LE(0, 30) // extra length
    centralHeader.writeUInt16LE(0, 32) // comment length
    centralHeader.writeUInt16LE(0, 34) // disk number
    centralHeader.writeUInt16LE(0, 36) // internal attrs
    centralHeader.writeUInt32LE(0, 38) // external attrs
    centralHeader.writeUInt32LE(offset, 42)

    centralParts.push(centralHeader, nameBuf)
    offset += localHeader.length + nameBuf.length + payload.length
  }

  const centralDir = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(EOCD_SIG, 0)
  eocd.writeUInt16LE(0, 4) // disk number
  eocd.writeUInt16LE(0, 6) // central dir start disk
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralDir.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20) // comment length

  return Buffer.concat([...localParts, centralDir, eocd])
}

/**
 * Parse and verify a ZIP archive Buffer, returning a Map<string, Buffer>.
 * Rejects truncated archives, unsupported compression methods, CRC mismatches,
 * and path traversal entries.
 */
export function readZipBuffer(input, { maxEntries = 50_000, maxTotalBytes = 512 * 1024 * 1024 } = {}) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input)
  if (buf.length < 22) {
    throw new Error('Invalid ZIP archive: file is too small')
  }

  // Locate End of Central Directory (EOCD) scanning backwards from the end (max 64 KiB comment).
  const minOffset = Math.max(0, buf.length - 22 - 0xffff)
  let eocdOffset = -1
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20)
      if (i + 22 + commentLen === buf.length) {
        eocdOffset = i
        break
      }
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid ZIP archive: missing end of central directory record')
  }

  const entryCount = buf.readUInt16LE(eocdOffset + 10)
  const centralSize = buf.readUInt32LE(eocdOffset + 12)
  const centralOffset = buf.readUInt32LE(eocdOffset + 16)

  if (entryCount > maxEntries) {
    throw new Error(`ZIP archive exceeds maximum entry count (${maxEntries})`)
  }
  if (centralOffset + centralSize > eocdOffset) {
    throw new Error('Invalid ZIP archive: central directory bounds exceed file size')
  }

  const files = new Map()
  let cursor = centralOffset
  let totalUncompressed = 0

  for (let idx = 0; idx < entryCount; idx += 1) {
    if (cursor + 46 > centralOffset + centralSize) {
      throw new Error('Invalid ZIP archive: truncated central directory entry')
    }
    if (buf.readUInt32LE(cursor) !== CENTRAL_DIR_HEADER_SIG) {
      throw new Error('Invalid ZIP archive: bad central directory signature')
    }
    const method = buf.readUInt16LE(cursor + 10)
    const expectedCrc = buf.readUInt32LE(cursor + 16)
    const compSize = buf.readUInt32LE(cursor + 20)
    const uncompSize = buf.readUInt32LE(cursor + 24)
    const nameLen = buf.readUInt16LE(cursor + 28)
    const extraLen = buf.readUInt16LE(cursor + 30)
    const commentLen = buf.readUInt16LE(cursor + 32)
    const localOffset = buf.readUInt32LE(cursor + 42)

    const rawName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8')
    cursor += 46 + nameLen + extraLen + commentLen

    // Skip explicit directory markers (trailing `/`).
    if (rawName.endsWith('/')) continue
    const name = normalizeZipPath(rawName)
    if (files.has(name)) {
      throw new Error(`Duplicate ZIP entry: ${name}`)
    }

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== LOCAL_FILE_HEADER_SIG) {
      throw new Error(`Invalid ZIP archive: bad local header for ${name}`)
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26)
    const localExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compSize
    if (dataEnd > buf.length) {
      throw new Error(`Invalid ZIP archive: truncated data for ${name}`)
    }

    const remainingBudget = maxTotalBytes - totalUncompressed
    if (uncompSize > remainingBudget) {
      throw new Error(`ZIP archive exceeds maximum uncompressed size (${maxTotalBytes} bytes)`)
    }

    const compressed = buf.subarray(dataStart, dataEnd)
    let data
    if (method === METHOD_STORE) {
      if (compressed.length > remainingBudget) {
        throw new Error(`ZIP archive exceeds maximum uncompressed size (${maxTotalBytes} bytes)`)
      }
      data = Buffer.from(compressed)
    } else if (method === METHOD_DEFLATE) {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: remainingBudget })
      } catch (err) {
        if (err?.code === 'ERR_BUFFER_TOO_LARGE') {
          throw new Error(`ZIP archive exceeds maximum uncompressed size (${maxTotalBytes} bytes)`, { cause: err })
        }
        throw err
      }
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${name}`)
    }

    totalUncompressed += data.length
    if (totalUncompressed > maxTotalBytes) {
      throw new Error(`ZIP archive exceeds maximum uncompressed size (${maxTotalBytes} bytes)`)
    }

    if (data.length !== uncompSize) {
      throw new Error(`ZIP entry size mismatch for ${name}`)
    }
    if (crc32(data) !== expectedCrc) {
      throw new Error(`ZIP entry CRC-32 mismatch for ${name}`)
    }
    files.set(name, data)
  }

  return files
}

/**
 * Verify a ZIP archive Buffer without throwing; returns `{ ok, entryCount, totalBytes, error }`.
 */
export function verifyZipBuffer(input) {
  try {
    const files = readZipBuffer(input)
    let totalBytes = 0
    for (const data of files.values()) totalBytes += data.length
    return { ok: true, entryCount: files.size, totalBytes }
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) }
  }
}
