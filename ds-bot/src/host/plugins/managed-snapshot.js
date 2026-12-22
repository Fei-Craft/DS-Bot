import { constants } from 'node:fs'
import { lstat, mkdir, open, opendir, realpath, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { syncDirRequired } from '../files.js'

export async function stagePlugin(source, destination, signal) {
  const root = await lstat(source)
  if (!root.isDirectory()) throw new Error('Unsafe plugin directory')
  source = await realpath(source)
  const current = await lstat(source)
  if (!current.isDirectory() || current.dev !== root.dev || current.ino !== root.ino) throw new Error('Plugin directory changed')
  let entries = 0
  let total = 0
  async function copy(dir, target, depth) {
    if (depth > 32 || relative(dir, await realpath(dir))) throw new Error('Unsafe plugin directory')
    for await (const { name } of await opendir(dir)) {
      signal?.throwIfAborted()
      if (++entries > 2048) throw new Error('Too many plugin entries')
      const path = join(dir, name)
      if (relative(source, path).length > 1024 || /[\\:\p{Cc}\ufffd]/u.test(name)) throw new Error('Invalid plugin path')
      const stat = await lstat(path)
      const out = join(target, name)
      if (stat.isDirectory()) {
        await mkdir(out, { mode: 0o700 })
        await copy(path, out, depth + 1)
        continue
      }
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe plugin entry')
      total += stat.size
      if (stat.size > 8 * 1024 * 1024 || total > 64 * 1024 * 1024) throw new Error('Plugin size limit exceeded')
      const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
      try {
        const current = await file.stat()
        if (!current.isFile() || current.nlink !== 1 || current.dev !== stat.dev || current.ino !== stat.ino
          || relative(path, await realpath(path))) throw new Error('Plugin entry changed')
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
    await syncDirRequired(target)
  }
  await copy(source, destination, 0)
}
