import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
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
const RECLAIM_LOCK_PATH = `${LOCK_PATH}.reclaim`
const LOCK_POLL_MS = 50
const LOCK_TIMEOUT_MS = 120_000
const LOCK_MAX_AGE_MS = 5 * 60_000
const EMPTY_LOCK_GRACE_MS = 5_000
const RECLAIM_STALE_MS = 30_000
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
    join(APP_DIR, 'src'),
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

function parseLockPid(raw) {
  const first = raw.trim().split(':')[0]
  if (!/^\d+$/.test(first)) return null
  const pid = Number.parseInt(first, 10)
  return Number.isInteger(pid) && pid > 0 ? pid : null
}

function isLockStale(st, raw) {
  if (Date.now() - st.mtimeMs > LOCK_MAX_AGE_MS) return true
  const pid = parseLockPid(raw)
  if (pid !== null) return !isPidAlive(pid)
  // Empty or unparseable lock file: wait past EMPTY_LOCK_GRACE_MS so a worker
  // still flushing its initial writeSync() is never mistaken for a corrupt lock.
  return Date.now() - st.mtimeMs > EMPTY_LOCK_GRACE_MS
}

function tryClearStaleLock() {
  const reclaimContent = `${process.pid}:${randomBytes(6).toString('hex')}\n`
  let reclaimFd = null
  try {
    reclaimFd = openSync(RECLAIM_LOCK_PATH, 'wx')
  } catch (err) {
    if (err?.code === 'EEXIST') {
      try {
        const reclaimSt = statSync(RECLAIM_LOCK_PATH)
        if (Date.now() - reclaimSt.mtimeMs > RECLAIM_STALE_MS) {
          const reclaimRaw = readFileSync(RECLAIM_LOCK_PATH, 'utf8')
          if (
            Date.now() - statSync(RECLAIM_LOCK_PATH).mtimeMs > RECLAIM_STALE_MS
            && readFileSync(RECLAIM_LOCK_PATH, 'utf8') === reclaimRaw
          ) {
            unlinkSync(RECLAIM_LOCK_PATH)
          }
        }
      } catch {
        // Another worker already released or removed the reclaim lock.
      }
    }
    return
  }
  try {
    writeSync(reclaimFd, reclaimContent)
    closeSync(reclaimFd)
    reclaimFd = null
    const st = statSync(LOCK_PATH)
    const raw = readFileSync(LOCK_PATH, 'utf8')
    if (
      isLockStale(st, raw)
      && readFileSync(RECLAIM_LOCK_PATH, 'utf8') === reclaimContent
      && readFileSync(LOCK_PATH, 'utf8') === raw
    ) {
      unlinkSync(LOCK_PATH)
    }
  } catch {
    // Lock was already released or removed by another worker.
  } finally {
    if (reclaimFd !== null) {
      try { closeSync(reclaimFd) } catch {}
    }
    try {
      if (readFileSync(RECLAIM_LOCK_PATH, 'utf8') === reclaimContent) {
        unlinkSync(RECLAIM_LOCK_PATH)
      }
    } catch {
      // Ignore if already removed.
    }
  }
}

function withDistBuildLock(fn) {
  const lockContent = `${process.pid}:${randomBytes(6).toString('hex')}\n`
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
