import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const runCapture = promisify(execFile)

export function createRegionScreenshot(screenAccess, run = runCapture) {
  let capturing = false
  return async () => {
    if (capturing) return { status: 'cancelled' }
    capturing = true
    let folder
    try {
      folder = await mkdtemp(join(tmpdir(), 'dsb-screenshot-'))
      const target = join(folder, 'screenshot.png')
      try {
        await run('/usr/sbin/screencapture', ['-i', '-s', '-x', '-t', 'png', target])
      } catch (error) {
        const detail = String(error?.stderr ?? '').trim()
        if (error?.code === 1 && (!detail || /\bcancell?ed\b/iu.test(detail))) return { status: 'cancelled' }
        // macOS preflight also reports denied before the first request.
        return { status: ['denied', 'restricted'].includes(screenAccess()) ? 'permission' : 'failed' }
      }
      const png = await readFile(target).catch(error => {
        if (error.code !== 'ENOENT') throw error
        return null
      })
      return png?.length ? { status: 'captured', png } : { status: 'cancelled' }
    } catch {
      return { status: 'failed' }
    } finally {
      if (folder) await rm(folder, { recursive: true, force: true }).catch(() => {})
      capturing = false
    }
  }
}
