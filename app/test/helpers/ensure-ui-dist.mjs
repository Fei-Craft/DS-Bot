import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const APP_DIR = fileURLToPath(new URL('../..', import.meta.url))
export const REPO_DIR = fileURLToPath(new URL('../../..', import.meta.url))
export const UI_DIST_DIR = join(APP_DIR, 'ui/dist')

const LOCK_PATH = join(
  tmpdir(),
  `ds-bot-ui-dist-${createHash('sha1').update(APP_DIR).digest('hex').slice(0, 12)}.lock`,
)
const LOCK_POLL_MS = 50
const LOCK_TIMEOUT_MS = 120_000
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, ms)
}

function newestMtimeMs(target) {
  const st = statSync(target)
  if (!st.isDirectory()) return st.mtimeMs
  let newest = st.mtimeMs
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    if (entry.name === 'dist' || entry.name === 'node_modules') continue
    const child = newestMtimeMs(join(target, entry.name))
    if (child > newest) newest = child
  }
  return newest
}

function isDistStale() {
  const htmlPath = join(UI_DIST_DIR, 'index.html')
  const assetsDir = join(UI_DIST_DIR, 'assets')
  if (!existsSync(htmlPath) || !existsSync(assetsDir)) return true
  const builtAt = statSync(htmlPath).mtimeMs
  const inputs = [
    join(APP_DIR, 'vite.config.js'),
    join(APP_DIR, 'ui/index.html'),
    join(APP_DIR, 'ui/src'),
    join(REPO_DIR, 'ds-bot/src/client'),
    join(REPO_DIR, 'ds-bot/src/deep-view'),
    join(REPO_DIR, 'ds-bot/src/shared'),
  ]
  return inputs.some(input => existsSync(input) && newestMtimeMs(input) > builtAt)
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code !== 'ESRCH'
  }
}

function tryClearStaleLock() {
  try {
    const st = statSync(LOCK_PATH)
    const raw = readFileSync(LOCK_PATH, 'utf8').trim()
    const pid = Number.parseInt(raw, 10)
    const expired = Date.now() - st.mtimeMs > LOCK_TIMEOUT_MS
    if (expired || (Number.isInteger(pid) && !isPidAlive(pid))) {
      unlinkSync(LOCK_PATH)
    }
  } catch {
    // Lock was already released or removed by another worker.
  }
}

function withDistBuildLock(fn) {
  const lockContent = `${process.pid}\n`
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  let acquired = false
  while (!acquired) {
    try {
      const fd = openSync(LOCK_PATH, 'wx')
      try {
        writeSync(fd, lockContent)
      } finally {
        closeSync(fd)
      }
      acquired = true
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err
      tryClearStaleLock()
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for ui/dist build lock (${LOCK_PATH})`)
      }
      sleepSync(LOCK_POLL_MS)
    }
  }
  try {
    return fn()
  } finally {
    try {
      if (readFileSync(LOCK_PATH, 'utf8') === lockContent) {
        unlinkSync(LOCK_PATH)
      }
    } catch {
      // Ignore if already removed.
    }
  }
}

/**
 * Ensures `app/ui/dist` exists and is up to date, serializing `vite build`
 * across parallel test workers so concurrent tests never empty or truncate
 * `app/ui/dist` while another test is building or reading it.
 */
export function ensureFreshUiDist() {
  withDistBuildLock(() => {
    if (!isDistStale()) return
    execFileSync(process.execPath, [join(APP_DIR, 'node_modules/vite/bin/vite.js'), 'build'], {
      cwd: APP_DIR,
      stdio: 'pipe',
    })
  })
}
