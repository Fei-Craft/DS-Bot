// Zero-dependency ZIP archive writer, reader, and verifier built on node:zlib.
// Supports STORE (0) and DEFLATE (8) entries with UTF-8 filenames (flag bit 11),
// Zip64 extensions (>65,535 entries or >4 GiB archives), streaming file-backed I/O,
// CRC-32 integrity checks, and strict zip-slip path validation.
import { createReadStream, createWriteStream } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { createDeflateRaw, createInflateRaw, deflateRawSync, inflateRawSync } from 'node:zlib'

const LOCAL_FILE_HEADER_SIG = 0x04034b50
const CENTRAL_DIR_HEADER_SIG = 0x02014b50
const EOCD_SIG = 0x06054b50
const ZIP64_EOCD_SIG = 0x06064b50
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50
const ZIP64_EXTRA_ID = 0x0001
const UNICODE_PATH_EXTRA_ID = 0x7075
const UTF8_FLAG = 0x0800

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true })
let gb18030FatalDecoder = null
try {
  gb18030FatalDecoder = new TextDecoder('gb18030', { fatal: true })
} catch {
  gb18030FatalDecoder = null
}
const latin1Decoder = new TextDecoder('windows-1252')

function parseUnicodePathExtra(extraBuf, rawNameBytes) {
  if (!extraBuf || extraBuf.length < 9) return null
  let pos = 0
  while (pos + 4 <= extraBuf.length) {
    const id = extraBuf.readUInt16LE(pos)
    const size = extraBuf.readUInt16LE(pos + 2)
    pos += 4
    if (pos + size > extraBuf.length) break
    if (id === UNICODE_PATH_EXTRA_ID && size >= 5) {
      const version = extraBuf.readUInt8(pos)
      if (version === 1) {
        const expectedCrc = extraBuf.readUInt32LE(pos + 1)
        if (expectedCrc === crc32(rawNameBytes)) {
          return extraBuf.subarray(pos + 5, pos + size).toString('utf8')
        }
      }
    }
    pos += size
  }
  return null
}

function decodeZipEntryName(rawNameBytes, flags, extraBuf) {
  const unicodeExtra = parseUnicodePathExtra(extraBuf, rawNameBytes)
  if (unicodeExtra !== null) return unicodeExtra
  if ((flags & UTF8_FLAG) !== 0) return rawNameBytes.toString('utf8')
  try {
    return utf8FatalDecoder.decode(rawNameBytes)
  } catch {
    if (gb18030FatalDecoder) {
      try {
        return gb18030FatalDecoder.decode(rawNameBytes)
      } catch { /* fall through */ }
    }
    return latin1Decoder.decode(rawNameBytes)
  }
}
const ENCRYPTED_FLAG = 0x0001
const DATA_DESCRIPTOR_FLAG = 0x0008
const METHOD_STORE = 0
const METHOD_DEFLATE = 8
const UINT16_MAX = 0xffff
const UINT32_MAX = 0xffffffff

// Standard IEEE 802.3 CRC-32 table.
const CRC_TABLE = new Uint32Array(256)
for (let i = 0; i < 256; i += 1) {
  let c = i
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
  }
  CRC_TABLE[i] = c >>> 0
}

export function crc32Update(crc, buffer) {
  let c = crc ^ 0xffffffff
  for (let i = 0; i < buffer.length; i += 1) {
    c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

export function crc32(buffer) {
  return crc32Update(0, buffer)
}

function buildZip64Extra({ uncompSize, compSize, localOffset }) {
  const fields = []
  if (uncompSize >= UINT32_MAX) fields.push(BigInt(uncompSize))
  if (compSize >= UINT32_MAX) fields.push(BigInt(compSize))
  if (localOffset !== undefined && localOffset >= UINT32_MAX) fields.push(BigInt(localOffset))
  if (fields.length === 0) return Buffer.alloc(0)
  const buf = Buffer.alloc(4 + fields.length * 8)
  buf.writeUInt16LE(ZIP64_EXTRA_ID, 0)
  buf.writeUInt16LE(fields.length * 8, 2)
  for (let i = 0; i < fields.length; i += 1) {
    buf.writeBigUInt64LE(fields[i], 4 + i * 8)
  }
  return buf
}

function parseZip64Extra(extraBuf, needUncomp, needComp, needOffset) {
  let pos = 0
  while (pos + 4 <= extraBuf.length) {
    const id = extraBuf.readUInt16LE(pos)
    const size = extraBuf.readUInt16LE(pos + 2)
    pos += 4
    if (pos + size > extraBuf.length) break
    if (id === ZIP64_EXTRA_ID) {
      let cur = pos
      let uncompSize = null
      let compSize = null
      let localOffset = null
      if (needUncomp && cur + 8 <= pos + size) {
        uncompSize = Number(extraBuf.readBigUInt64LE(cur))
        cur += 8
      }
      if (needComp && cur + 8 <= pos + size) {
        compSize = Number(extraBuf.readBigUInt64LE(cur))
        cur += 8
      }
      if (needOffset && cur + 8 <= pos + size) {
        localOffset = Number(extraBuf.readBigUInt64LE(cur))
      }
      return { uncompSize, compSize, localOffset }
    }
    pos += size
  }
  return { uncompSize: null, compSize: null, localOffset: null }
}

function buildEocdBuffers(entryCount, centralSize, centralOffset) {
  const needZip64 = entryCount >= UINT16_MAX || centralSize >= UINT32_MAX || centralOffset >= UINT32_MAX
  const parts = []
  if (needZip64) {
    const z64Offset = centralOffset + centralSize
    const z64Eocd = Buffer.alloc(56)
    z64Eocd.writeUInt32LE(ZIP64_EOCD_SIG, 0)
    z64Eocd.writeBigUInt64LE(44n, 4) // size of remaining record
    z64Eocd.writeUInt16LE(45, 12) // version made by (4.5)
    z64Eocd.writeUInt16LE(45, 14) // version needed (4.5)
    z64Eocd.writeUInt32LE(0, 16) // disk number
    z64Eocd.writeUInt32LE(0, 20) // central dir start disk
    z64Eocd.writeBigUInt64LE(BigInt(entryCount), 24)
    z64Eocd.writeBigUInt64LE(BigInt(entryCount), 32)
    z64Eocd.writeBigUInt64LE(BigInt(centralSize), 40)
    z64Eocd.writeBigUInt64LE(BigInt(centralOffset), 48)

    const locator = Buffer.alloc(20)
    locator.writeUInt32LE(ZIP64_EOCD_LOCATOR_SIG, 0)
    locator.writeUInt32LE(0, 4) // disk with zip64 eocd
    locator.writeBigUInt64LE(BigInt(z64Offset), 8)
    locator.writeUInt32LE(1, 16) // total disks
    parts.push(z64Eocd, locator)
  }

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(EOCD_SIG, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entryCount >= UINT16_MAX ? UINT16_MAX : entryCount, 8)
  eocd.writeUInt16LE(entryCount >= UINT16_MAX ? UINT16_MAX : entryCount, 10)
  eocd.writeUInt32LE(centralSize >= UINT32_MAX ? UINT32_MAX : centralSize, 12)
  eocd.writeUInt32LE(centralOffset >= UINT32_MAX ? UINT32_MAX : centralOffset, 16)
  eocd.writeUInt16LE(0, 20)
  parts.push(eocd)
  return parts
}

export function writeBufferChunk(stream, buf) {
  if (stream.errored) {
    return Promise.reject(stream.errored)
  }
  if (stream.destroyed || stream.writableEnded || stream.closed) {
    return Promise.reject(new Error('ZIP output stream closed before write completed'))
  }
  return new Promise((resolve, reject) => {
    let settled = false
    const onError = (err) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }
    const onClose = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(stream.errored ?? new Error('ZIP output stream closed before write completed'))
    }
    const onDrain = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }
    const cleanup = () => {
      stream.off('error', onError)
      stream.off('close', onClose)
      stream.off('drain', onDrain)
    }
    stream.on('error', onError)
    stream.once('close', onClose)
    if (stream.write(buf)) {
      if (!settled) {
        settled = true
        cleanup()
        resolve()
      }
    } else {
      stream.once('drain', onDrain)
    }
  })
}

// Worst-case RFC 1951 DEFLATE stored-block overhead for ~4 GiB is ~328 KiB (5 bytes per 65,535 bytes).
// Reserve a 1 MiB safety margin so incompressible streams near UINT32_MAX always advertise Zip64 (v4.5)
// in the local header before streaming, matching the 24-byte Zip64 trailing data descriptor.
const DEFLATE_ZIP64_MARGIN = 1024 * 1024

export function needsLocalZip64Header(uncompSize, method) {
  return uncompSize >= UINT32_MAX
    || (method === METHOD_DEFLATE && uncompSize >= UINT32_MAX - DEFLATE_ZIP64_MARGIN)
}

/**
 * Stream a ZIP archive directly to `outputPath` on disk without buffering all entry data in RAM.
 * Accepts an array, iterable, or async iterable of entries; each entry supports
 * `{ name, data?: Buffer|Uint8Array|string, filePath?: string, mtime?: Date, compress?: boolean, cleanup?: () => Promise<void> | void }`.
 */
export async function createZipFile(outputPath, entries, { strictWindows = process.platform === 'win32', mode, forceLocalZip64 = false } = {}) {
  const isIterable = entries != null
    && (typeof entries[Symbol.iterator] === 'function' || typeof entries[Symbol.asyncIterator] === 'function')
  if (!isIterable) throw new TypeError('entries must be an iterable')
  const out = createWriteStream(outputPath, mode !== undefined ? { mode } : undefined)
  let outError = null
  const onOutError = (err) => {
    outError = err
  }
  out.on('error', onOutError)
  const centralParts = []
  const seen = new Set()
  let offset = 0
  let entryCount = 0

  try {
    for await (const entry of entries) {
      try {
        if (outError) throw outError
        const name = normalizeZipPath(entry.name, { strictWindows })
        if (seen.has(name)) {
          throw new Error(`Duplicate ZIP entry: ${name}`)
        }
        seen.add(name)

      const nameBuf = Buffer.from(name, 'utf8')
      const { dosTime, dosDate } = dosDateTime(entry.mtime)

      if (typeof entry.filePath === 'string' && entry.filePath !== '') {
        const st = await stat(entry.filePath)
        const uncompSize = st.size
        const wantCompress = entry.compress !== false && uncompSize > 32
        const method = wantCompress ? METHOD_DEFLATE : METHOD_STORE
        const useLocalZip64 = forceLocalZip64 || needsLocalZip64Header(uncompSize, method)
        const versionNeeded = useLocalZip64 ? 45 : 20
        const flags = UTF8_FLAG | DATA_DESCRIPTOR_FLAG

        let localExtra = Buffer.alloc(0)
        if (useLocalZip64) {
          localExtra = Buffer.alloc(20)
          localExtra.writeUInt16LE(ZIP64_EXTRA_ID, 0)
          localExtra.writeUInt16LE(16, 2)
          localExtra.writeBigUInt64LE(0n, 4) // uncompressed size (in Zip64 data descriptor)
          localExtra.writeBigUInt64LE(0n, 12) // compressed size (in Zip64 data descriptor)
        }

        const localHeader = Buffer.alloc(30)
        localHeader.writeUInt32LE(LOCAL_FILE_HEADER_SIG, 0)
        localHeader.writeUInt16LE(versionNeeded, 4)
        localHeader.writeUInt16LE(flags, 6)
        localHeader.writeUInt16LE(method, 8)
        localHeader.writeUInt16LE(dosTime, 10)
        localHeader.writeUInt16LE(dosDate, 12)
        localHeader.writeUInt32LE(0, 14) // crc in data descriptor
        localHeader.writeUInt32LE(0, 18) // compSize in data descriptor
        localHeader.writeUInt32LE(0, 22) // uncompSize in data descriptor
        localHeader.writeUInt16LE(nameBuf.length, 26)
        localHeader.writeUInt16LE(localExtra.length, 28)

        const localOffset = offset
        await writeBufferChunk(out, localHeader)
        await writeBufferChunk(out, nameBuf)
        if (localExtra.length > 0) {
          await writeBufferChunk(out, localExtra)
        }
        offset += localHeader.length + nameBuf.length + localExtra.length

        let checksum = 0
        let actualUncomp = 0
        let compSize = 0
        const src = createReadStream(entry.filePath)
        if (method === METHOD_DEFLATE) {
          const deflater = createDeflateRaw({ level: 6 })
          let pipeErr = null
          const pipePromise = (async () => {
            for await (const chunk of deflater) {
              if (outError) throw outError
              compSize += chunk.length
              await writeBufferChunk(out, chunk)
            }
          })().catch((err) => {
            pipeErr = err
            deflater.destroy(err)
          })
          try {
            for await (const chunk of src) {
              if (outError) throw outError
              if (pipeErr) throw pipeErr
              actualUncomp += chunk.length
              checksum = crc32Update(checksum, chunk)
              if (!deflater.write(chunk)) {
                await new Promise((res, rej) => {
                  if (outError) return rej(outError)
                  if (pipeErr) return rej(pipeErr)
                  if (out.errored) return rej(out.errored)
                  if (out.destroyed || out.closed) return rej(new Error('ZIP output stream closed before write completed'))
                  if (deflater.errored) return rej(deflater.errored)
                  if (deflater.destroyed || deflater.closed) return rej(new Error('ZIP deflater stream closed before write completed'))
                  let settled = false
                  const cleanup = () => {
                    deflater.off('drain', onDrain)
                    deflater.off('error', onErr)
                    deflater.off('close', onClose)
                    out.off('error', onErr)
                    out.off('close', onClose)
                  }
                  const onDrain = () => {
                    if (settled) return
                    settled = true
                    cleanup()
                    res()
                  }
                  const onErr = (err) => {
                    if (settled) return
                    settled = true
                    cleanup()
                    rej(err)
                  }
                  const onClose = () => {
                    if (settled) return
                    settled = true
                    cleanup()
                    rej(outError ?? pipeErr ?? out.errored ?? deflater.errored ?? new Error('ZIP stream closed before write completed'))
                  }
                  deflater.once('drain', onDrain)
                  deflater.once('error', onErr)
                  deflater.once('close', onClose)
                  out.once('error', onErr)
                  out.once('close', onClose)
                })
              }
            }
            deflater.end()
            await pipePromise
            if (pipeErr) throw pipeErr
            if (outError) throw outError
          } catch (err) {
            deflater.destroy()
            src.destroy()
            await pipePromise
            throw err
          }
        } else {
          for await (const chunk of src) {
            if (outError) throw outError
            actualUncomp += chunk.length
            compSize += chunk.length
            checksum = crc32Update(checksum, chunk)
            await writeBufferChunk(out, chunk)
          }
        }
        offset += compSize

        const needZ64Descriptor = useLocalZip64 || compSize >= UINT32_MAX || actualUncomp >= UINT32_MAX
        let descriptor
        if (needZ64Descriptor) {
          descriptor = Buffer.alloc(24)
          descriptor.writeUInt32LE(0x08074b50, 0)
          descriptor.writeUInt32LE(checksum, 4)
          descriptor.writeBigUInt64LE(BigInt(compSize), 8)
          descriptor.writeBigUInt64LE(BigInt(actualUncomp), 16)
        } else {
          descriptor = Buffer.alloc(16)
          descriptor.writeUInt32LE(0x08074b50, 0)
          descriptor.writeUInt32LE(checksum, 4)
          descriptor.writeUInt32LE(compSize, 8)
          descriptor.writeUInt32LE(actualUncomp, 12)
        }
        await writeBufferChunk(out, descriptor)
        offset += descriptor.length

        const centralExtra = buildZip64Extra({ uncompSize: actualUncomp, compSize, localOffset })
        const centralVersion = centralExtra.length > 0 ? 45 : 20
        const centralHeader = Buffer.alloc(46)
        centralHeader.writeUInt32LE(CENTRAL_DIR_HEADER_SIG, 0)
        centralHeader.writeUInt16LE(centralVersion, 4)
        centralHeader.writeUInt16LE(centralVersion, 6)
        centralHeader.writeUInt16LE(flags, 8)
        centralHeader.writeUInt16LE(method, 10)
        centralHeader.writeUInt16LE(dosTime, 12)
        centralHeader.writeUInt16LE(dosDate, 14)
        centralHeader.writeUInt32LE(checksum, 16)
        centralHeader.writeUInt32LE(compSize >= UINT32_MAX ? UINT32_MAX : compSize, 20)
        centralHeader.writeUInt32LE(actualUncomp >= UINT32_MAX ? UINT32_MAX : actualUncomp, 24)
        centralHeader.writeUInt16LE(nameBuf.length, 28)
        centralHeader.writeUInt16LE(centralExtra.length, 30)
        centralHeader.writeUInt16LE(0, 32)
        centralHeader.writeUInt16LE(0, 34)
        centralHeader.writeUInt16LE(0, 36)
        centralHeader.writeUInt32LE(0, 38)
        centralHeader.writeUInt32LE(localOffset >= UINT32_MAX ? UINT32_MAX : localOffset, 42)
        centralParts.push(centralHeader, nameBuf, centralExtra)
      } else {
        const rawData = typeof entry.data === 'string'
          ? Buffer.from(entry.data, 'utf8')
          : Buffer.isBuffer(entry.data)
            ? entry.data
            : Buffer.from(entry.data ?? [])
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
        const localOffset = offset
        const localExtra = buildZip64Extra({ uncompSize: rawData.length, compSize: payload.length })
        const centralExtra = buildZip64Extra({ uncompSize: rawData.length, compSize: payload.length, localOffset })
        const versionNeeded = (localExtra.length > 0 || centralExtra.length > 0) ? 45 : 20

        const localHeader = Buffer.alloc(30)
        localHeader.writeUInt32LE(LOCAL_FILE_HEADER_SIG, 0)
        localHeader.writeUInt16LE(versionNeeded, 4)
        localHeader.writeUInt16LE(UTF8_FLAG, 6)
        localHeader.writeUInt16LE(method, 8)
        localHeader.writeUInt16LE(dosTime, 10)
        localHeader.writeUInt16LE(dosDate, 12)
        localHeader.writeUInt32LE(checksum, 14)
        localHeader.writeUInt32LE(payload.length >= UINT32_MAX ? UINT32_MAX : payload.length, 18)
        localHeader.writeUInt32LE(rawData.length >= UINT32_MAX ? UINT32_MAX : rawData.length, 22)
        localHeader.writeUInt16LE(nameBuf.length, 26)
        localHeader.writeUInt16LE(localExtra.length, 28)

        await writeBufferChunk(out, localHeader)
        await writeBufferChunk(out, nameBuf)
        if (localExtra.length > 0) await writeBufferChunk(out, localExtra)
        await writeBufferChunk(out, payload)
        offset += localHeader.length + nameBuf.length + localExtra.length + payload.length

        const centralHeader = Buffer.alloc(46)
        centralHeader.writeUInt32LE(CENTRAL_DIR_HEADER_SIG, 0)
        centralHeader.writeUInt16LE(versionNeeded, 4)
        centralHeader.writeUInt16LE(versionNeeded, 6)
        centralHeader.writeUInt16LE(UTF8_FLAG, 8)
        centralHeader.writeUInt16LE(method, 10)
        centralHeader.writeUInt16LE(dosTime, 12)
        centralHeader.writeUInt16LE(dosDate, 14)
        centralHeader.writeUInt32LE(checksum, 16)
        centralHeader.writeUInt32LE(payload.length >= UINT32_MAX ? UINT32_MAX : payload.length, 20)
        centralHeader.writeUInt32LE(rawData.length >= UINT32_MAX ? UINT32_MAX : rawData.length, 24)
        centralHeader.writeUInt16LE(nameBuf.length, 28)
        centralHeader.writeUInt16LE(centralExtra.length, 30)
        centralHeader.writeUInt16LE(0, 32)
        centralHeader.writeUInt16LE(0, 34)
        centralHeader.writeUInt16LE(0, 36)
        centralHeader.writeUInt32LE(0, 38)
        centralHeader.writeUInt32LE(localOffset >= UINT32_MAX ? UINT32_MAX : localOffset, 42)
        centralParts.push(centralHeader, nameBuf, centralExtra)
      }
      entryCount += 1
      } finally {
        if (typeof entry?.cleanup === 'function') {
          await entry.cleanup()
        }
      }
    }

    const centralDir = Buffer.concat(centralParts)
    await writeBufferChunk(out, centralDir)
    const eocdBuffers = buildEocdBuffers(entryCount, centralDir.length, offset)
    for (const tail of eocdBuffers) {
      await writeBufferChunk(out, tail)
    }
    const totalBytes = offset + centralDir.length + eocdBuffers.reduce((sum, b) => sum + b.length, 0)

    if (outError) throw outError
    await new Promise((resolve, reject) => {
      if (outError) return reject(outError)
      const cleanup = () => {
        out.off('error', onErr)
        out.off('finish', onFinish)
        out.off('close', onClose)
      }
      const onErr = (err) => {
        cleanup()
        reject(err)
      }
      const onFinish = () => {
        cleanup()
        if (outError) reject(outError)
        else resolve()
      }
      const onClose = () => {
        cleanup()
        if (outError) reject(outError)
        else reject(new Error('ZIP output stream closed before finishing'))
      }
      out.once('error', onErr)
      out.once('finish', onFinish)
      out.once('close', onClose)
      out.end()
    })
    return { sizeBytes: totalBytes, entryCount }
  } catch (err) {
    out.destroy()
    throw err
  } finally {
    out.off('error', onOutError)
  }
}

async function readExact(fh, position, length) {
  const buf = Buffer.alloc(length)
  let total = 0
  while (total < length) {
    const { bytesRead } = await fh.read(buf, total, length - total, position + total)
    if (bytesRead === 0) break
    total += bytesRead
  }
  return total === length ? buf : buf.subarray(0, total)
}

/**
 * Stream-parse and verify a ZIP archive directly from disk via `zipPath`.
 * Invokes `onEntry({ name, size, stream })` for each entry (when provided),
 * validating CRC-32, decompressed length, duplicate names, and zip-slip safety
 * without loading the entire archive into RAM.
 */
export async function readZipFile(
  zipPath,
  onEntry = null,
  { maxEntries = 200_000, maxTotalBytes = 16 * 1024 * 1024 * 1024, strictWindows = process.platform === 'win32' } = {},
) {
  const fh = await open(zipPath, 'r')
  try {
    const st = await fh.stat()
    const fileSize = st.size
    if (fileSize < 22) {
      throw new Error('Invalid ZIP archive: file is too small')
    }

    const tailLen = Math.min(fileSize, 22 + 0xffff + 20)
    const tailStart = fileSize - tailLen
    const tail = await readExact(fh, tailStart, tailLen)

    let eocdRel = -1
    for (let i = tail.length - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === EOCD_SIG) {
        const commentLen = tail.readUInt16LE(i + 20)
        if (i + 22 + commentLen === tail.length) {
          eocdRel = i
          break
        }
      }
    }
    if (eocdRel === -1) {
      throw new Error('Invalid ZIP archive: missing end of central directory record')
    }
    const eocdOffset = tailStart + eocdRel

    let entryCount = tail.readUInt16LE(eocdRel + 10)
    let centralSize = tail.readUInt32LE(eocdRel + 12)
    let centralOffset = tail.readUInt32LE(eocdRel + 16)

    // Check for Zip64 End of Central Directory Locator immediately preceding EOCD.
    if (eocdOffset >= 20) {
      const locBuf = eocdRel >= 20
        ? tail.subarray(eocdRel - 20, eocdRel)
        : await readExact(fh, eocdOffset - 20, 20)
      if (locBuf.length === 20 && locBuf.readUInt32LE(0) === ZIP64_EOCD_LOCATOR_SIG) {
        const z64EocdOffset = Number(locBuf.readBigUInt64LE(8))
        if (!Number.isSafeInteger(z64EocdOffset) || z64EocdOffset < 0 || z64EocdOffset + 56 > eocdOffset - 20) {
          throw new Error('Invalid ZIP64 archive: Zip64 EOCD offset out of bounds')
        }
        const z64Buf = await readExact(fh, z64EocdOffset, 56)
        if (z64Buf.length < 56 || z64Buf.readUInt32LE(0) !== ZIP64_EOCD_SIG) {
          throw new Error('Invalid ZIP64 archive: bad Zip64 EOCD record')
        }
        entryCount = Number(z64Buf.readBigUInt64LE(32))
        centralSize = Number(z64Buf.readBigUInt64LE(40))
        centralOffset = Number(z64Buf.readBigUInt64LE(48))
      }
    }

    if (!Number.isSafeInteger(entryCount) || entryCount < 0) {
      throw new Error('Invalid ZIP archive: invalid entry count')
    }
    if (entryCount > maxEntries) {
      throw new Error(`ZIP archive exceeds maximum entry count (${maxEntries})`)
    }
    if (
      !Number.isSafeInteger(centralOffset) || centralOffset < 0
      || !Number.isSafeInteger(centralSize) || centralSize < 0
    ) {
      throw new Error('Invalid ZIP archive: invalid central directory bounds')
    }
    if (centralOffset + centralSize > eocdOffset) {
      throw new Error('Invalid ZIP archive: central directory bounds exceed file size')
    }
    const maxCentralSize = Math.min(64 * 1024 * 1024, Math.max(64 * 1024, maxEntries * 512))
    if (centralSize > maxCentralSize) {
      throw new Error(`Invalid ZIP archive: central directory size exceeds limit (${maxCentralSize} bytes)`)
    }

    const centralBuf = await readExact(fh, centralOffset, centralSize)
    const seen = new Set()
    let cursor = 0
    let totalUncompressed = 0

    for (let idx = 0; idx < entryCount; idx += 1) {
      if (cursor + 46 > centralBuf.length) {
        throw new Error('Invalid ZIP archive: truncated central directory entry')
      }
      if (centralBuf.readUInt32LE(cursor) !== CENTRAL_DIR_HEADER_SIG) {
        throw new Error('Invalid ZIP archive: bad central directory signature')
      }
      const flags = centralBuf.readUInt16LE(cursor + 8)
      const method = centralBuf.readUInt16LE(cursor + 10)
      const expectedCrc = centralBuf.readUInt32LE(cursor + 16)
      let compSize = centralBuf.readUInt32LE(cursor + 20)
      let uncompSize = centralBuf.readUInt32LE(cursor + 24)
      const nameLen = centralBuf.readUInt16LE(cursor + 28)
      const extraLen = centralBuf.readUInt16LE(cursor + 30)
      const commentLen = centralBuf.readUInt16LE(cursor + 32)
      let localOffset = centralBuf.readUInt32LE(cursor + 42)
      if (cursor + 46 + nameLen + extraLen + commentLen > centralBuf.length) {
        throw new Error('Invalid ZIP archive: truncated central directory entry')
      }

      const rawNameBytes = centralBuf.subarray(cursor + 46, cursor + 46 + nameLen)
      const extraBuf = centralBuf.subarray(cursor + 46 + nameLen, cursor + 46 + nameLen + extraLen)
      const rawName = decodeZipEntryName(rawNameBytes, flags, extraBuf)
      cursor += 46 + nameLen + extraLen + commentLen

      if (uncompSize === UINT32_MAX || compSize === UINT32_MAX || localOffset === UINT32_MAX) {
        const z64 = parseZip64Extra(extraBuf, uncompSize === UINT32_MAX, compSize === UINT32_MAX, localOffset === UINT32_MAX)
        if (z64.uncompSize !== null) uncompSize = z64.uncompSize
        if (z64.compSize !== null) compSize = z64.compSize
        if (z64.localOffset !== null) localOffset = z64.localOffset
      }

      if (rawName.endsWith('/') || rawName.endsWith('\\')) continue
      const name = normalizeZipPath(rawName, { strictWindows })
      if (seen.has(name)) {
        throw new Error(`Duplicate ZIP entry: ${name}`)
      }
      seen.add(name)

      const localHeader = await readExact(fh, localOffset, 30)
      if (localHeader.length < 30 || localHeader.readUInt32LE(0) !== LOCAL_FILE_HEADER_SIG) {
        throw new Error(`Invalid ZIP archive: bad local header for ${name}`)
      }
      const localFlags = localHeader.readUInt16LE(6)
      if ((flags & ENCRYPTED_FLAG) !== 0 || (localFlags & ENCRYPTED_FLAG) !== 0) {
        throw new Error(`Unsupported encrypted ZIP entry: ${name}`)
      }
      const localNameLen = localHeader.readUInt16LE(26)
      const localExtraLen = localHeader.readUInt16LE(28)
      const dataStart = localOffset + 30 + localNameLen + localExtraLen
      const dataEnd = dataStart + compSize
      if (dataEnd > fileSize) {
        throw new Error(`Invalid ZIP archive: truncated data for ${name}`)
      }

      const remainingBudget = maxTotalBytes - totalUncompressed
      if (uncompSize > remainingBudget) {
        throw new Error(`ZIP archive exceeds maximum uncompressed size (${maxTotalBytes} bytes)`)
      }
      if (method === METHOD_STORE && compSize !== uncompSize) {
        throw new Error(`ZIP entry size mismatch for ${name}`)
      }
      const entryLimit = Math.min(uncompSize, remainingBudget)

      let actualCrc = 0
      let actualLen = 0

      async function* decodedChunks() {
        if (method === METHOD_STORE) {
          if (compSize === 0) return
          const rawStream = createReadStream(zipPath, { start: dataStart, end: dataEnd - 1 })
          try {
            for await (const chunk of rawStream) {
              actualLen += chunk.length
              if (actualLen > entryLimit) {
                if (actualLen > remainingBudget) {
                  throw new Error(`ZIP archive exceeds maximum uncompressed size (${maxTotalBytes} bytes)`)
                }
                throw new Error(`ZIP entry ${name} exceeds maximum uncompressed size (${entryLimit} bytes)`)
              }
              actualCrc = crc32Update(actualCrc, chunk)
              yield chunk
            }
          } finally {
            rawStream.destroy()
          }
        } else if (method === METHOD_DEFLATE) {
          if (compSize === 0) return
          const rawStream = createReadStream(zipPath, { start: dataStart, end: dataEnd - 1 })
          const inflater = createInflateRaw()
          const onRawError = (err) => {
            inflater.destroy(err)
          }
          rawStream.on('error', onRawError)
          rawStream.pipe(inflater)
          try {
            for await (const chunk of inflater) {
              actualLen += chunk.length
              if (actualLen > entryLimit) {
                if (actualLen > remainingBudget) {
                  throw new Error(`ZIP archive exceeds maximum uncompressed size (${maxTotalBytes} bytes)`)
                }
                throw new Error(`ZIP entry ${name} exceeds maximum uncompressed size (${entryLimit} bytes)`)
              }
              actualCrc = crc32Update(actualCrc, chunk)
              yield chunk
            }
          } finally {
            rawStream.off('error', onRawError)
            rawStream.unpipe(inflater)
            rawStream.destroy()
            inflater.destroy()
          }
        } else {
          throw new Error(`Unsupported ZIP compression method ${method} for ${name}`)
        }
      }

      if (typeof onEntry === 'function') {
        await onEntry({ name, size: uncompSize, chunks: decodedChunks() })
      } else {
        for await (const chunk of decodedChunks()) {
          void chunk
        }
      }

      if (actualLen !== uncompSize) {
        throw new Error(`ZIP entry size mismatch for ${name}`)
      }
      if (actualCrc !== expectedCrc) {
        throw new Error(`ZIP entry CRC-32 mismatch for ${name}`)
      }
      totalUncompressed += actualLen
    }

    return { entryCount: seen.size, totalBytes: totalUncompressed }
  } finally {
    await fh.close()
  }
}

export async function verifyZipFile(zipPath, opts) {
  try {
    const res = await readZipFile(zipPath, null, opts)
    return { ok: true, entryCount: res.entryCount, totalBytes: res.totalBytes }
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) }
  }
}

const WINDOWS_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i

/**
 * Normalize and validate a ZIP entry path, rejecting absolute paths, drive letters,
 * NUL/control bytes, and `..` traversal segments. When `strictWindows` is true (default),
 * also rejects Windows trailing dot/space segments, colons (ADS), and reserved device names.
 */
export function normalizeZipPath(raw, { strictWindows = true } = {}) {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new Error('ZIP entry path must be a non-empty string')
  }
  if (raw.includes('\0')) {
    throw new Error('ZIP entry path contains NUL byte')
  }
  // Reject ASCII control characters (0x01-0x1f).
  for (let i = 0; i < raw.length; i += 1) {
    if (raw.charCodeAt(i) < 0x20) {
      throw new Error(`ZIP entry path contains control character: ${raw}`)
    }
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
    if (/^[a-zA-Z]:/.test(seg)) {
      throw new Error(`ZIP entry path contains drive letter segment: ${raw}`)
    }
    if (strictWindows) {
      if (seg.includes(':')) {
        throw new Error(`ZIP entry path contains disallowed colon character: ${raw}`)
      }
      if (/[. ]$/.test(seg)) {
        throw new Error(`ZIP entry path contains trailing dot or space segment: ${raw}`)
      }
      if (WINDOWS_RESERVED_DEVICE_RE.test(seg)) {
        throw new Error(`ZIP entry path contains reserved Windows device name: ${raw}`)
      }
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
export function createZipBuffer(entries, { strictWindows = process.platform === 'win32' } = {}) {
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array')
  if (entries.length > 0xffff) {
    throw new Error(`createZipBuffer exceeds 65,535-entry ZIP32 limit (${entries.length} entries); use createZipFile for Zip64 archives`)
  }
  const localParts = []
  const centralParts = []
  let offset = 0
  const seen = new Set()

  for (const entry of entries) {
    const name = normalizeZipPath(entry.name, { strictWindows })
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
    if (nameBuf.length > 0xffff) {
      throw new Error(`ZIP entry filename exceeds 65,535 bytes: ${name}`)
    }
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
    if (payload.length > 0xffffffff || rawData.length > 0xffffffff || offset > 0xffffffff) {
      throw new Error('createZipBuffer exceeds 4 GiB ZIP32 limit; use createZipFile for Zip64 archives')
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
  if (centralDir.length > 0xffffffff || offset > 0xffffffff) {
    throw new Error('createZipBuffer exceeds 4 GiB ZIP32 limit; use createZipFile for Zip64 archives')
  }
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
export function readZipBuffer(
  input,
  { maxEntries = 50_000, maxTotalBytes = 512 * 1024 * 1024, strictWindows = process.platform === 'win32' } = {},
) {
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

  if (entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw new Error('ZIP64 archives are not supported by readZipBuffer; use readZipFile instead')
  }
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
    const flags = buf.readUInt16LE(cursor + 8)
    const method = buf.readUInt16LE(cursor + 10)
    const expectedCrc = buf.readUInt32LE(cursor + 16)
    const compSize = buf.readUInt32LE(cursor + 20)
    const uncompSize = buf.readUInt32LE(cursor + 24)
    const nameLen = buf.readUInt16LE(cursor + 28)
    const extraLen = buf.readUInt16LE(cursor + 30)
    const commentLen = buf.readUInt16LE(cursor + 32)
    const localOffset = buf.readUInt32LE(cursor + 42)
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error('ZIP64 entries are not supported by readZipBuffer; use readZipFile instead')
    }
    if (cursor + 46 + nameLen + extraLen + commentLen > centralOffset + centralSize) {
      throw new Error('Invalid ZIP archive: truncated central directory entry')
    }

    const rawNameBytes = buf.subarray(cursor + 46, cursor + 46 + nameLen)
    const extraBuf = buf.subarray(cursor + 46 + nameLen, cursor + 46 + nameLen + extraLen)
    const rawName = decodeZipEntryName(rawNameBytes, flags, extraBuf)
    cursor += 46 + nameLen + extraLen + commentLen

    // Skip explicit directory markers (trailing `/` or `\`).
    if (rawName.endsWith('/') || rawName.endsWith('\\')) continue
    const name = normalizeZipPath(rawName, { strictWindows })
    if (files.has(name)) {
      throw new Error(`Duplicate ZIP entry: ${name}`)
    }

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== LOCAL_FILE_HEADER_SIG) {
      throw new Error(`Invalid ZIP archive: bad local header for ${name}`)
    }
    const localFlags = buf.readUInt16LE(localOffset + 6)
    if ((flags & ENCRYPTED_FLAG) !== 0 || (localFlags & ENCRYPTED_FLAG) !== 0) {
      throw new Error(`Unsupported encrypted ZIP entry: ${name}`)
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
    if (method === METHOD_STORE && compSize !== uncompSize) {
      throw new Error(`ZIP entry size mismatch for ${name}`)
    }
    const entryLimit = Math.min(uncompSize, remainingBudget)

    const compressed = buf.subarray(dataStart, dataEnd)
    let data
    if (method === METHOD_STORE) {
      if (compressed.length > entryLimit) {
        if (compressed.length > remainingBudget) {
          throw new Error(`ZIP archive exceeds maximum uncompressed size (${maxTotalBytes} bytes)`)
        }
        throw new Error(`ZIP entry ${name} exceeds maximum uncompressed size (${entryLimit} bytes)`)
      }
      data = Buffer.from(compressed)
    } else if (method === METHOD_DEFLATE) {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: Math.max(1, entryLimit) })
      } catch (err) {
        if (err?.code === 'ERR_BUFFER_TOO_LARGE') {
          if (entryLimit < remainingBudget) {
            throw new Error(`ZIP entry ${name} exceeds maximum uncompressed size (${entryLimit} bytes)`, { cause: err })
          }
          throw new Error(`ZIP archive exceeds maximum uncompressed size (${maxTotalBytes} bytes)`, { cause: err })
        }
        throw err
      }
      if (data.length > entryLimit) {
        if (data.length > remainingBudget) {
          throw new Error(`ZIP archive exceeds maximum uncompressed size (${maxTotalBytes} bytes)`)
        }
        throw new Error(`ZIP entry ${name} exceeds maximum uncompressed size (${entryLimit} bytes)`)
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
