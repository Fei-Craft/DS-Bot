import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute } from 'node:path'

// The Host's stage-file limit. Keep the main-process read bounded independently of the page.
const MAX_FILE_BYTES = 16 * 1024 * 1024

export async function readDroppedFile(path, size) {
  if (typeof path !== 'string' || !isAbsolute(path) || !Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_BYTES) return null
  let file
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    const stat = await file.stat()
    if (!stat.isFile() || stat.size !== size) return null
    const buffer = Buffer.allocUnsafe(size + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    // The composer has already budgeted the size from the OS drop.
    return length === size ? buffer.subarray(0, length).toString('base64') : null
  } catch {
    return null
  } finally {
    await file?.close().catch(() => {})
  }
}
