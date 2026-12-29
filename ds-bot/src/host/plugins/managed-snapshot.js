import { constants } from 'node:fs'
import { lstat, mkdir, open, opendir, realpath, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { syncDir } from '../files.js'
import { isManagedPath, isPluginFilename } from './managed-path.js'

export async function stagePlugin(source, destination, signal, { data = false } = {}) {
  let entries = 0
  let total = 0
  async function copy(dir, target, depth) {
    if (depth > 32 || !await isManagedPath(dir, true)) throw new Error('Unsafe plugin directory')
    for await (const { name } of await opendir(dir)) {
      signal?.throwIfAborted()
      if (!data && ++entries > 2048) throw new Error('Too many plugin entries')
      const path = join(dir, name)
      if (relative(source, path).length > 1024 || !isPluginFilename(name)) throw new Error('Invalid plugin path')
      const stat = await lstat(path)
      const out = join(target, name)
      if (stat.isDirectory()) {
        await mkdir(out, { mode: 0o700 })
        await copy(path, out, depth + 1)
        continue
      }
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe plugin entry')
      total += stat.size
      if (!data && (stat.size > 8 * 1024 * 1024 || total > 64 * 1024 * 1024)) throw new Error('Plugin size limit exceeded')
      const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
      try {
        const current = await file.stat()
        if (!current.isFile() || current.nlink !== 1 || current.dev !== stat.dev || current.ino !== stat.ino
          || relative(path, await realpath(path))) throw new Error('Plugin entry changed')
        if (data) {
          // Runtime data can exceed manifest limits. Bound memory and stop at the observed size.
          const stream = file.createReadStream({ autoClose: false, end: stat.size, signal })
          await writeFile(out, stream, { flag: 'wx', mode: 0o600, flush: true, signal })
          if (stream.bytesRead !== stat.size) throw new Error('Plugin data changed size')
          continue
        }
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
    // Persist created entries inside each snapshot directory before commit publishes it.
    await syncDir(target)
  }
  await copy(source, destination, 0)
}
