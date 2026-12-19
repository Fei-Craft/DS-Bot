import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const runCapture = promisify(execFile)
const cancelled = /\bcancell?ed\b/iu

export function createRegionScreenshot(screenAccess, run = runCapture) {
  let capturing = false
  // macOS preflight also reports denied before the first request.
  const failureStatus = () => ['denied', 'restricted'].includes(screenAccess()) ? 'permission' : 'failed'

  return async () => {
    if (capturing) return { status: 'cancelled' }
    capturing = true
    let folder
    try {
      folder = await mkdtemp(join(tmpdir(), 'dsb-screenshot-'))
      const target = join(folder, 'screenshot.png')
      let output
      try {
        output = await run('/usr/sbin/screencapture', ['-i', '-s', '-x', '-t', 'png', target])
      } catch (error) {
        const detail = String(error?.stderr ?? '').trim()
        if (error?.code === 1 && cancelled.test(detail)) return { status: 'cancelled' }
        const status = failureStatus()
        return { status: error?.code === 1 && !detail && status !== 'permission' ? 'cancelled' : status }
      }
      const png = await readFile(target).catch(error => {
        if (error.code !== 'ENOENT') throw error
        return null
      })
      if (png?.length) return { status: 'captured', png }
      const detail = String(output?.stderr ?? '').trim()
      return { status: detail && !cancelled.test(detail) ? failureStatus() : 'cancelled' }
    } catch {
      return { status: 'failed' }
    } finally {
      if (folder) await rm(folder, { recursive: true, force: true }).catch(() => {})
      capturing = false
    }
  }
}
