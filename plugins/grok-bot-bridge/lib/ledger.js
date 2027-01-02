// Persistent per-job ledger.
//
// Layout inside the state directory:
//   jobs/<jobId>.json              one canonical record per job, atomically replaced
//   jobs/<jobId>.lock/             generation-safe cross-process dir mutex
//   answers/<jobId>.txt            the one accepted answer body (first write wins)
//   answers/<jobId>.commit.json    durable commit metadata (mode/sha256) written before .txt
//   archive/<jobId>-late-<n>.txt   answers that arrived after the job went terminal
//   archive/<jobId>-invalid-<n>.json  forensic metadata of token-mismatch attempts
//
// Invariants:
//   - terminal states (completed / failed / timed_out) never change and their
//     result is never overwritten — late or forged input is archived, never merged;
//   - `unknown` is uncertain, not terminal: a cryptographically valid answer may
//     still resolve it, because the token proves the routine saw the payload;
//   - every mutation happens inside the job lock and re-reads the record, so a
//     status sweep and an answer racing the same moment cannot both win.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { link, mkdir, readdir, readFile, rename, rm, rmdir, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'

const LOCAL_HOST = hostname()

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists (owned by another user); ESRCH means gone.
    return error?.code === 'EPERM'
  }
}

export const JOB_STATUSES = ['submitted', 'waiting', 'completed', 'failed', 'timed_out', 'unknown']
export const TERMINAL_STATUSES = new Set(['completed', 'failed', 'timed_out'])
// States in which a valid-token answer may still settle the job.
const ANSWERABLE_STATUSES = new Set(['submitted', 'waiting', 'unknown'])
// A job whose submit POST never got a verdict within this window almost
// certainly died with the process that sent it — reconcile it to unknown.
const SUBMIT_INTERRUPTED_MS = 30_000

export const MAX_ANSWER_BYTES = 1024 * 1024 // 1 MiB, enforced on both sides
// Bounded retention: forensic archives are evidence, not a growth vector.
// The first ARCHIVE_KEEP_PER_JOB late or invalid specimens per job are kept
// on disk; further attempts are still counted in the job record but no new
// archive file is written.
export const ARCHIVE_KEEP_PER_JOB = 50
// Orphan answers (for job ids that never existed) have no owning job record,
// so a per-job cap cannot bound them: an attacker can mint unlimited random
// yet well-formed job ids. Enforce a GLOBAL cap across all orphan files —
// count and bytes. Once either is reached, further orphan bodies are counted
// and dropped, never written. The accounting runs under one global lock so
// concurrent writers cannot overshoot.
export const ORPHAN_MAX_FILES = 200
export const ORPHAN_MAX_BYTES = 8 * 1024 * 1024
const LOCK_STALE_MS = 30_000
const LOCK_RETRY_MS = 40
const LOCK_WAIT_MS = 35_000
const PROMPT_PREVIEW_CHARS = 200
const BODY_PREVIEW_CHARS = 512

export const sha256hex = (input) => createHash('sha256').update(input).digest('hex')

export function isValidJobId(value) {
  return typeof value === 'string' && /^job_[0-9a-f]{32}$/.test(value)
}

// Caller-supplied idempotency key: printable, path-safe, bounded. Required on
// every delegate call — the webhook must never be hit twice for one logical
// delegation, even across MCP retries, restarts or parallel processes.
const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/
export function isValidRequestId(value) {
  return typeof value === 'string' && REQUEST_ID_PATTERN.test(value)
}

// Digest of the delegation content the caller pinned to a requestId. A replay
// with identical content returns the original job; diverging content under a
// reused requestId is a hard conflict.
export function contentDigestOf({ target, prompt, timeoutMs }) {
  return sha256hex(JSON.stringify({ target, prompt, timeoutMs }))
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

const TRANSIENT_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const FS_RETRY_MAX = 5
const FS_RETRY_BASE_MS = 15

async function retryTransientFs(fn) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn()
    } catch (error) {
      if (!TRANSIENT_FS_CODES.has(error?.code) || attempt >= FS_RETRY_MAX) throw error
      await sleep(FS_RETRY_BASE_MS * (attempt + 1))
    }
  }
}

const LOCK_BUSY_CODES = new Set(['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES', 'EBUSY'])

async function writeTextAtomic(path, text, mode = 0o600) {
  const temp = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  try {
    await writeFile(temp, text, { encoding: 'utf8', mode })
    await retryTransientFs(() => rename(temp, path))
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

// A hard link publishes the complete file without replacing a concurrent winner.
async function writeTextExclusive(path, text, mode = 0o600) {
  const temp = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  try {
    await writeFile(temp, text, { encoding: 'utf8', mode })
    try {
      await retryTransientFs(() => link(temp, path))
      return true
    } catch (error) {
      if (error?.code === 'EEXIST') return false
      throw error
    }
  } finally {
    await rm(temp, { force: true }).catch(() => {})
  }
}

// --- generation-safe cross-process directory mutex --------------------------
// Each lock acquisition stages a private directory containing a unique
// `owner-<128-bit-nonce>` file and atomically renames it onto `lockDir`.
// Because a live lock directory is NEVER empty from the nanosecond it exists:
//   - renameSync(stageDir, lockDir) fails with ENOTEMPTY/EEXIST on POSIX (and
//     EPERM/EACCES/EEXIST on Windows) whenever a live lock is present;
//   - stale reclaim unlinks ONLY the exact stale `owner-<oldGen>` filenames it
//     observed and only calls rmdirSync(lockDir) if it actually unlinked a
//     stale entry. If another waiter already reclaimed the stale lock and
//     placed its own `owner-<newGen>` lock dir, unlinkSync(owner-<oldGen>)
//     fails with ENOENT and rmdirSync cannot remove a non-empty dir anyway —
//     so a slow waiter can NEVER delete another process's live lock;
//   - release unlinks ONLY its own `owner-<myGen>`, so a stalled holder whose
//     lock was reclaimed can NEVER delete the new holder's lock either.
export async function withDirLock(lockDir, fn, {
  label = lockDir,
  staleMs = LOCK_STALE_MS,
  retryMs = LOCK_RETRY_MS,
  waitMs = LOCK_WAIT_MS,
  onBeforeStaleReclaim = null,
} = {}) {
  const gen = randomBytes(16).toString('hex')
  const ownerFile = `owner-${gen}`
  const stageDir = `${lockDir}.stage-${process.pid}-${gen}`
  const stageOwner = join(stageDir, ownerFile)
  let stageCreated = false
  let held = false

  try {
    mkdirSync(stageDir, { mode: 0o700 })
    stageCreated = true
    writeFileSync(
      stageOwner,
      `${JSON.stringify({ pid: process.pid, host: LOCAL_HOST, gen, acquiredAt: Date.now() })}\n`,
      { mode: 0o600 },
    )

    const started = Date.now()
    let attempts = 0
    while (!held) {
      if (attempts > 0) {
        const now = new Date()
        try { utimesSync(stageOwner, now, now) } catch { /* ignore */ }
      }
      attempts += 1
      try {
        renameSync(stageDir, lockDir)
        held = true
        stageCreated = false
        break
      } catch (error) {
        if (!LOCK_BUSY_CODES.has(error?.code)) throw error
        let reclaimed = false
        try {
          const entries = readdirSync(lockDir)
          if (entries.length === 0) {
            // An empty lock dir cannot be a live lock (live locks are always
            // born containing owner-<gen>). Only rmdir it; if a live lock took
            // over in the meantime, rmdir fails safely with ENOTEMPTY.
            if (typeof onBeforeStaleReclaim === 'function') {
              await onBeforeStaleReclaim({ lockDir, staleEntries: [] })
            }
            try {
              rmdirSync(lockDir)
              reclaimed = true
            } catch { /* ENOTEMPTY / ENOENT — retry normally */ }
          } else {
            const nowMs = Date.now()
            const staleEntries = []
            let hasLiveEntry = false
            for (const entry of entries) {
              const entryPath = join(lockDir, entry)
              try {
                const info = statSync(entryPath)
                if (nowMs - info.mtimeMs <= staleMs) {
                  hasLiveEntry = true
                  continue
                }
                // Even if mtime exceeds staleMs (e.g. laptop sleep or SIGSTOP),
                // NEVER steal a lock whose owning process on this host is still alive.
                let ownerAlive = false
                try {
                  const meta = JSON.parse(readFileSync(entryPath, 'utf8'))
                  if (typeof meta?.pid === 'number' && (!meta.host || meta.host === LOCAL_HOST)) {
                    ownerAlive = isPidAlive(meta.pid)
                  }
                } catch { /* corrupt/unreadable owner file: reclaimable after staleMs */ }
                if (ownerAlive) {
                  hasLiveEntry = true
                } else {
                  staleEntries.push(entry)
                }
              } catch {
                hasLiveEntry = true
              }
            }
            if (!hasLiveEntry && staleEntries.length > 0) {
              if (typeof onBeforeStaleReclaim === 'function') {
                await onBeforeStaleReclaim({ lockDir, staleEntries: [...staleEntries] })
              }
              let unlinkedAny = false
              for (const entry of staleEntries) {
                try {
                  unlinkSync(join(lockDir, entry))
                  unlinkedAny = true
                } catch { /* ENOENT: another waiter already reclaimed this generation */ }
              }
              if (unlinkedAny) {
                try {
                  rmdirSync(lockDir)
                } catch { /* ENOTEMPTY if a new live lock already moved in — safe */ }
                reclaimed = true
              }
            }
          }
        } catch (inspectError) {
          if (inspectError?.code === 'ENOENT' && (error?.code === 'ENOTEMPTY' || error?.code === 'EEXIST')) {
            reclaimed = true
          }
        }

        if (reclaimed) continue
        if (Date.now() - started > waitMs) {
          const timeout = new Error(`timed out acquiring the ledger lock for ${label}`)
          timeout.code = 'lock_timeout'
          throw timeout
        }
        await sleep(retryMs)
      }
    }

    const ownerPath = join(lockDir, ownerFile)
    const isHeld = () => {
      try {
        return existsSync(ownerPath)
      } catch {
        return false
      }
    }
    const assertHeld = () => {
      if (!isHeld()) {
        const error = new Error(`ledger lock lost for ${label}`)
        error.code = 'lock_lost'
        throw error
      }
    }
    return await fn({ ownerFile, ownerPath, isHeld, assertHeld })
  } finally {
    if (held) {
      let unlinkedMine = false
      try {
        await retryTransientFs(() => unlink(join(lockDir, ownerFile)))
        unlinkedMine = true
      } catch { /* ENOENT: our generation was already reclaimed — never touch lockDir */ }
      if (unlinkedMine) {
        try {
          await rmdir(lockDir)
        } catch { /* ENOTEMPTY / ENOENT: another waiter took over — safe */ }
      }
    }
    if (stageCreated) {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {})
    }
  }
}

export function createLedger({ stateDir, redact: redactFn, lockOptions = {} }) {
  const redact = typeof redactFn === 'function' ? redactFn : (text) => String(text ?? '')
  const jobsDir = join(stateDir, 'jobs')
  const answersDir = join(stateDir, 'answers')
  const archiveDir = join(stateDir, 'archive')
  const requestsDir = join(stateDir, 'requests')
  const serversDir = join(stateDir, '.servers')
  const migrationLockDir = join(stateDir, '.migration.lock')

  async function assertInitialized() {
    const required = [
      { name: 'state directory', dir: stateDir },
      { name: 'jobs directory', dir: jobsDir },
      { name: 'requests directory', dir: requestsDir },
    ]
    for (const item of required) {
      let info
      try {
        info = await stat(item.dir)
      } catch (error) {
        if (error?.code === 'ENOENT') {
          const err = new Error(
            `existing initialized ledger not found at ${stateDir} (missing ${item.name}: ${item.dir}); pass the server's absolute state directory`,
          )
          err.code = 'ledger_not_initialized'
          throw err
        }
        throw error
      }
      if (!info.isDirectory()) {
        const err = new Error(
          `existing initialized ledger not found at ${stateDir} (${item.dir} is not a directory); pass the server's absolute state directory`,
        )
        err.code = 'ledger_not_initialized'
        throw err
      }
    }
  }

  async function isLockDirLive(lockDir) {
    let entries
    try {
      entries = await readdir(lockDir)
    } catch (error) {
      if (error?.code === 'ENOENT') return false
      throw error
    }
    const staleMs = lockOptions.staleMs ?? LOCK_STALE_MS
    const now = Date.now()
    for (const name of entries) {
      const filePath = join(lockDir, name)
      let info
      try {
        info = await stat(filePath)
      } catch {
        continue
      }
      let owner = null
      try {
        owner = JSON.parse(await readFile(filePath, 'utf8'))
      } catch {
        owner = null
      }
      if (owner && owner.host === LOCAL_HOST && Number.isInteger(owner.pid)) {
        if (isPidAlive(owner.pid)) return true
        continue
      }
      if (now - info.mtimeMs < staleMs) return true
    }
    return false
  }

  async function isMigrationLockLive() {
    return isLockDirLive(migrationLockDir)
  }

  async function assertNoMigrationInProgress() {
    if (await isMigrationLockLive()) {
      const err = new Error('ownerScope migration is in progress on this state directory; retry after cutover completes')
      err.code = 'migration_in_progress'
      throw err
    }
  }

  async function registerServer({ ownerScope = null } = {}) {
    await assertNoMigrationInProgress()
    await mkdir(serversDir, { recursive: true, mode: 0o700 })
    const markerPath = join(serversDir, `${process.pid}-${randomBytes(8).toString('hex')}.json`)
    const payload = {
      pid: process.pid,
      host: LOCAL_HOST,
      ownerScope: typeof ownerScope === 'string' && ownerScope !== '' ? ownerScope : null,
      startedAt: Date.now(),
    }
    await writeTextAtomic(markerPath, `${JSON.stringify(payload, null, 2)}\n`)
    try {
      await assertNoMigrationInProgress()
    } catch (error) {
      await unlink(markerPath).catch(() => {})
      throw error
    }
    let released = false
    const staleMs = lockOptions.staleMs ?? LOCK_STALE_MS
    const heartbeatMs = Math.max(500, Math.floor(staleMs / 3))
    const heartbeat = setInterval(() => {
      if (released) return
      const now = new Date()
      void utimes(markerPath, now, now).catch(() => {})
    }, heartbeatMs)
    heartbeat.unref?.()
    const cleanupSync = () => {
      if (released) return
      released = true
      clearInterval(heartbeat)
      try { unlinkSync(markerPath) } catch { /* already removed */ }
    }
    process.once('exit', cleanupSync)
    return async () => {
      process.off('exit', cleanupSync)
      if (released) return
      released = true
      clearInterval(heartbeat)
      await unlink(markerPath).catch(() => {})
    }
  }

  async function findActiveServers({ matchingScope } = {}) {
    let entries
    try {
      entries = await readdir(serversDir)
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
    const staleMs = lockOptions.staleMs ?? LOCK_STALE_MS
    const active = []
    for (const name of entries) {
      if (!name.endsWith('.json')) continue
      const markerPath = join(serversDir, name)
      let record = null
      try {
        record = JSON.parse(await readFile(markerPath, 'utf8'))
      } catch {
        continue
      }
      if (!record || typeof record !== 'object') continue
      if (record.host === LOCAL_HOST && Number.isInteger(record.pid)) {
        if (!isPidAlive(record.pid)) {
          await unlink(markerPath).catch(() => {})
          continue
        }
      } else {
        const info = await stat(markerPath).catch(() => null)
        if (!info || Date.now() - info.mtimeMs >= staleMs) continue
      }
      if (typeof matchingScope === 'string' && matchingScope !== '') {
        const scope = record.ownerScope
        const matches = scope === null || (
          typeof scope === 'string'
          && scope.length === matchingScope.length
          && timingSafeEqual(Buffer.from(scope, 'utf8'), Buffer.from(matchingScope, 'utf8'))
        )
        if (!matches) continue
      }
      active.push(record)
    }
    return active
  }

  async function waitForRequestLocksToDrain(timeoutMs) {
    const deadline = Date.now() + timeoutMs
    while (true) {
      let entries = []
      try {
        entries = await readdir(requestsDir)
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
      let anyLive = false
      for (const name of entries) {
        if (!name.endsWith('.lock')) continue
        if (await isLockDirLive(join(requestsDir, name))) {
          anyLive = true
          break
        }
      }
      if (!anyLive) return
      if (Date.now() >= deadline) {
        const err = new Error(
          'in-flight delegation reservations did not drain before ownerScope migration; stop the old bridge server and retry',
        )
        err.code = 'migration_blocked_active_delegation'
        throw err
      }
      await sleep(lockOptions.retryMs ?? LOCK_RETRY_MS)
    }
  }

  async function ensureDirs({ verifyPublication = false } = {}) {
    await mkdir(stateDir, { recursive: true, mode: 0o700 })
    await mkdir(jobsDir, { recursive: true, mode: 0o700 })
    await mkdir(answersDir, { recursive: true, mode: 0o700 })
    await mkdir(archiveDir, { recursive: true, mode: 0o700 })
    await mkdir(requestsDir, { recursive: true, mode: 0o700 })
    if (verifyPublication) {
      for (const dir of [requestsDir, answersDir]) {
        const probe = join(dir, `.publication-check-${randomBytes(16).toString('hex')}`)
        try {
          if (!await writeTextExclusive(probe, '')) throw new Error('publication check path already exists')
          await rm(probe)
        } catch (error) {
          throw new Error('state directory must support atomic hard-link publication', { cause: error })
        }
      }
    }
  }

  const jobPath = (jobId) => join(jobsDir, `${jobId}.json`)
  const lockPath = (jobId) => join(jobsDir, `${jobId}.lock`)
  const answerPath = (jobId) => join(answersDir, `${jobId}.txt`)
  const answerCommitPath = (jobId) => join(answersDir, `${jobId}.commit.json`)

  function assertJobId(jobId) {
    if (!isValidJobId(jobId)) {
      const error = new Error('invalid job id')
      error.code = 'invalid_job_id'
      throw error
    }
  }

  async function readJobRaw(jobId) {
    try {
      const text = await retryTransientFs(() => readFile(jobPath(jobId), 'utf8'))
      return JSON.parse(text)
    } catch (error) {
      if (error?.code === 'ENOENT') return null
      return { jobId, status: 'unknown', corrupt: true, error: 'ledger record is unreadable' }
    }
  }

  // --- cross-process generation-safe lock ---------------------------------
  async function withLock(lockKey, fn) {
    return withDirLock(lockPath(lockKey), fn, { ...lockOptions, label: lockKey })
  }

  // --- requestId idempotency records ---------------------------------------
  // requests/<sha256(requestId)>.json holds { requestId, contentDigest,
  // jobId|null, createdAt }. The record is created exclusively
  // inside the request lock BEFORE the webhook POST, so a concurrent or
  // post-crash retry can never produce a second submission for the same
  // logical delegation.

  function assertRequestId(requestId) {
    if (!isValidRequestId(requestId)) {
      const error = new Error('invalid request id')
      error.code = 'invalid_request_id'
      throw error
    }
  }

  const requestKey = (requestId) => sha256hex(requestId)
  const requestPath = (requestId) => join(requestsDir, `${requestKey(requestId)}.json`)
  const requestLockPath = (requestId) => join(requestsDir, `${requestKey(requestId)}.lock`)

  async function readRequestRaw(requestId) {
    let raw
    try {
      raw = await retryTransientFs(() => readFile(requestPath(requestId), 'utf8'))
    } catch (error) {
      if (error?.code === 'ENOENT') return null
      return { requestId, corrupt: true }
    }
    try {
      const record = JSON.parse(raw)
      if (!record || typeof record !== 'object' || record.requestId !== requestId) {
        return { requestId, corrupt: true }
      }
      return record
    } catch {
      return { requestId, corrupt: true }
    }
  }

  async function readRequestRawWithRetry(requestId) {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const rec = await readRequestRaw(requestId)
      if (rec !== null && rec.corrupt !== true) return rec
      if (attempt < 3) await sleep(15)
    }
    return readRequestRaw(requestId)
  }

  // Execute `fn` holding the per-requestId mutex. `fn(existing, saveRecord)`
  // receives the dedupe record or null plus an atomic compare-and-create
  // persistence helper. Even under worst-case filesystem races, only ONE
  // caller can win exclusive creation of requests/<sha>.json and proceed to
  // postWebhook(); any loser receives { created: false, existing } and must
  // dedupe/conflict without posting.
  async function withRequestLock(requestId, fn) {
    assertRequestId(requestId)
    await assertNoMigrationInProgress()
    return withDirLock(requestLockPath(requestId), async (lock) => {
      await assertNoMigrationInProgress()
      const existing = await readRequestRaw(requestId)
      const saveRecord = async (record) => {
        lock.assertHeld()
        await assertNoMigrationInProgress()
        const text = `${JSON.stringify(record, null, 2)}\n`
        const created = await writeTextExclusive(requestPath(requestId), text)
        if (created) return { created: true, record }
        return { created: false, existing: await readRequestRawWithRetry(requestId) }
      }
      return fn(existing, saveRecord)
    }, { ...lockOptions, label: `request:${requestId}` })
  }

  async function discardUnpublishedJob(jobId) {
    assertJobId(jobId)
    await withLock(jobId, async (lock) => {
      lock.assertHeld()
      const current = await readJobRaw(jobId)
      if (current !== null && !current.corrupt && current.status === 'submitted') {
        lock.assertHeld()
        await rm(jobPath(jobId), { force: true })
      }
    })
  }

  async function assertJobWritable(jobId, { lock, expectedRevision, nextJob } = {}) {
    if (lock) lock.assertHeld()
    const current = await readJobRaw(jobId)
    if (expectedRevision === null) {
      if (current !== null) {
        const error = new Error('job id already exists')
        error.code = 'job_exists'
        throw error
      }
      return null
    }
    if (current !== null && current.corrupt) {
      const error = new Error(`refusing to overwrite corrupt job ${jobId}`)
      error.code = 'stale_write'
      throw error
    }
    if (current !== null && TERMINAL_STATUSES.has(current.status)) {
      const isTerminalAuditUpdate = nextJob !== undefined
        && TERMINAL_STATUSES.has(nextJob.status)
        && current.status === nextJob.status
        && current.finishedAt === nextJob.finishedAt
        && current.answerBytes === nextJob.answerBytes
      if (!isTerminalAuditUpdate) {
        const error = new Error(`refusing to overwrite terminal job ${jobId}`)
        error.code = 'stale_write'
        throw error
      }
    }
    if (typeof expectedRevision === 'number') {
      const currentRev = current ? (current.revision ?? 0) : null
      if (currentRev !== expectedRevision) {
        const error = new Error(`refusing stale revision write for job ${jobId}`)
        error.code = 'stale_write'
        throw error
      }
    }
    return current
  }

  async function writeJob(job, { lock, expectedRevision } = {}) {
    const current = await assertJobWritable(job.jobId, { lock, expectedRevision, nextJob: job })
    job.revision = (current ? (current.revision ?? 0) : (job.revision ?? 0)) + 1
    job.updatedAt = Date.now()
    if (lock) lock.assertHeld()
    await writeTextAtomic(jobPath(job.jobId), `${JSON.stringify(job, null, 2)}\n`)
  }

  // Create the initial record. MUST be called before the webhook POST so a
  // crash mid-submit still leaves evidence of exactly one submission attempt.
  async function createJob({ jobId, target, prompt, tokenHash, deadlineAt, createdBy, requestId, ownerScope }) {
    assertJobId(jobId)
    const now = Date.now()
    const job = {
      version: 1,
      jobId,
      requestId: typeof requestId === 'string' ? requestId : undefined,
      ownerScope: typeof ownerScope === 'string' && ownerScope.length > 0 ? ownerScope : undefined,
      target,
      promptPreview: redact(String(prompt ?? '')).slice(0, PROMPT_PREVIEW_CHARS),
      replyTokenHash: tokenHash,
      status: 'submitted',
      createdAt: now,
      updatedAt: now,
      deadlineAt,
      createdBy: typeof createdBy === 'string' ? createdBy.slice(0, 80) : undefined,
      history: [{ at: now, event: 'created' }],
      answerBytes: 0,
      lateAnswers: 0,
      invalidAttempts: 0,
    }
    return withLock(jobId, async (lock) => {
      const existing = await readJobRaw(jobId)
      if (existing !== null) {
        const error = new Error('job id already exists')
        error.code = 'job_exists'
        throw error
      }
      await writeJob(job, { lock, expectedRevision: null })
      return job
    })
  }

  function pushEvent(job, event, extra = {}) {
    job.history.push({ at: Date.now(), event, ...extra })
    if (job.history.length > 40) job.history.splice(0, job.history.length - 40)
  }

  async function readCommittedAnswerMeta(jobId) {
    const existingAnswer = await readAnswer(jobId)
    if (existingAnswer === null) return null
    const existingBytes = Buffer.byteLength(existingAnswer, 'utf8')
    const actualSha256 = sha256hex(existingAnswer)
    let finishedAt = Date.now()
    try {
      const info = await stat(answerPath(jobId))
      if (typeof info.mtimeMs === 'number' && Number.isFinite(info.mtimeMs)) {
        finishedAt = Math.trunc(info.mtimeMs)
      }
    } catch { /* fallback to now */ }

    let committedMode = null
    let metadataValid = false
    try {
      const rawCommit = await retryTransientFs(() => readFile(answerCommitPath(jobId), 'utf8'))
      const parsed = JSON.parse(rawCommit)
      if (
        parsed
        && typeof parsed === 'object'
        && parsed.jobId === jobId
        && (parsed.mode === 'success' || parsed.mode === 'failure')
        && parsed.bytes === existingBytes
        && parsed.sha256 === actualSha256
      ) {
        committedMode = parsed.mode
        metadataValid = true
        if (typeof parsed.at === 'number' && Number.isFinite(parsed.at)) {
          finishedAt = Math.trunc(parsed.at)
        }
      }
    } catch { /* missing or unreadable commit sidecar — fail conservatively */ }

    return {
      existingAnswer,
      existingBytes,
      finishedAt,
      committedMode,
      metadataValid,
      resolvedStatus: metadataValid && committedMode === 'success' ? 'completed' : 'failed',
    }
  }

  function applyReconciledAnswerMeta(job, meta) {
    job.status = meta.resolvedStatus
    job.finishedAt = meta.finishedAt
    if (!meta.metadataValid) {
      delete job.answerBytes
      job.error = 'reconciled half-committed answer with missing or mismatched commit metadata'
      pushEvent(job, 'answer_reconcile_metadata_missing', { bytes: meta.existingBytes })
    } else {
      job.answerBytes = meta.existingBytes
      pushEvent(job, meta.committedMode === 'failure' ? 'answer_failed_reconciled' : 'answer_accepted_reconciled', { bytes: meta.existingBytes })
    }
  }

  // Reconcile a half-committed answer (answers/<jobId>.txt was atomically
  // created after token validation, then the process crashed before writeJob).
  // Preserves the first-write-wins answer on disk and restores its exact
  // committed disposition (completed vs failed) from answers/<jobId>.commit.json,
  // failing conservatively as 'failed' if commit metadata is missing/mismatched.
  async function reconcileCommittedAnswerInLock(job, { lock, expectedRevision }) {
    const meta = await readCommittedAnswerMeta(job.jobId)
    if (meta === null) return null
    applyReconciledAnswerMeta(job, meta)
    await writeJob(job, { lock, expectedRevision })
    return { job, existingAnswer: meta.existingAnswer, existingBytes: meta.existingBytes }
  }

  // Record the verdict of the one submission POST. accepted → waiting,
  // rejected/cancelled → failed (terminal), uncertain → unknown (answerable).
  // If a non-rejected submission's deadline already passed before settlement,
  // fold directly to timed_out so delegate() never reports an expired job as live.
  async function settleSubmission(jobId, outcome) {
    assertJobId(jobId)
    return withLock(jobId, async (lock) => {
      const job = await readJobRaw(jobId)
      if (job === null || job.corrupt || job.status !== 'submitted') return job
      const expectedRevision = job.revision ?? 0
      if (existsSync(answerPath(jobId))) {
        const reconciled = await reconcileCommittedAnswerInLock(job, { lock, expectedRevision })
        if (reconciled !== null) return reconciled.job
      }
      if (outcome.outcome === 'accepted') {
        job.status = 'waiting'
        pushEvent(job, 'submit_accepted', { httpStatus: outcome.status })
      } else if (outcome.outcome === 'rejected') {
        job.status = 'failed'
        job.error = redact(outcome.error ?? `submission rejected with HTTP ${outcome.status}`).slice(0, 200)
        if (outcome.preview) job.errorDetail = redact(outcome.preview).slice(0, BODY_PREVIEW_CHARS)
        job.finishedAt = Date.now()
        pushEvent(job, 'submit_rejected', { httpStatus: outcome.status })
      } else if (outcome.outcome === 'cancelled') {
        job.status = 'failed'
        job.error = redact(outcome.error ?? 'delegation cancelled before submission').slice(0, 200)
        job.finishedAt = Date.now()
        pushEvent(job, 'submit_cancelled')
      } else {
        job.status = 'unknown'
        job.submitAmbiguity = redact(outcome.error ?? `HTTP ${outcome.status ?? 'unknown'}`).slice(0, 200)
        if (outcome.preview) job.submitAmbiguityDetail = redact(outcome.preview).slice(0, BODY_PREVIEW_CHARS)
        pushEvent(job, 'submit_uncertain', { httpStatus: outcome.status ?? null })
      }
      if (outcome.outcome !== 'rejected' && outcome.outcome !== 'cancelled'
        && typeof job.deadlineAt === 'number' && Date.now() >= job.deadlineAt) {
        job.status = 'timed_out'
        job.finishedAt = Date.now()
        pushEvent(job, 'deadline_passed')
      }
      await writeJob(job, { lock, expectedRevision })
      return job
    })
  }

  // Lazily reconcile half-committed answers or fold a job whose deadline passed
  // into timed_out. Returns the job unchanged when no transition applies.
  async function sweepDeadline(jobId, job) {
    if (job === null || job.corrupt) return job
    if (!ANSWERABLE_STATUSES.has(job.status)) return job
    const now = Date.now()
    const expired = typeof job.deadlineAt === 'number' && now >= job.deadlineAt
    const interrupted = job.status === 'submitted'
      && typeof job.createdAt === 'number'
      && now - job.createdAt > SUBMIT_INTERRUPTED_MS
    const hasCommittedAnswer = existsSync(answerPath(jobId))
    if (!expired && !interrupted && !hasCommittedAnswer) return job
    return withLock(jobId, async (lock) => {
      const fresh = await readJobRaw(jobId)
      if (fresh === null || fresh.corrupt || !ANSWERABLE_STATUSES.has(fresh.status)) return fresh ?? job
      const expectedRevision = fresh.revision ?? 0
      // Reconcile an already-committed answer BEFORE checking deadline so a
      // crash between writing answers/<jobId>.txt and writeJob() never loses
      // the answer to timed_out.
      if (existsSync(answerPath(jobId))) {
        const reconciled = await reconcileCommittedAnswerInLock(fresh, { lock, expectedRevision })
        if (reconciled !== null) return reconciled.job
      }
      const freshNow = Date.now()
      if (typeof fresh.deadlineAt === 'number' && freshNow >= fresh.deadlineAt) {
        fresh.status = 'timed_out'
        fresh.finishedAt = freshNow
        pushEvent(fresh, 'deadline_passed')
        await writeJob(fresh, { lock, expectedRevision })
        return fresh
      }
      if (fresh.status === 'submitted'
        && typeof fresh.createdAt === 'number'
        && freshNow - fresh.createdAt > SUBMIT_INTERRUPTED_MS) {
        fresh.status = 'unknown'
        fresh.submitAmbiguity = 'submission interrupted: no verdict was recorded within 30s'
        pushEvent(fresh, 'submit_interrupted')
        await writeJob(fresh, { lock, expectedRevision })
        return fresh
      }
      return fresh
    })
  }

  async function getJob(jobId) {
    assertJobId(jobId)
    const job = await readJobRaw(jobId)
    if (job === null) return null
    return sweepDeadline(jobId, job)
  }

  async function listJobs() {
    await ensureDirs()
    let names
    try {
      names = await readdir(jobsDir)
    } catch {
      return []
    }
    const jobs = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const jobId = name.slice(0, -5)
      if (!isValidJobId(jobId)) continue
      const job = await readJobRaw(jobId)
      if (job !== null) jobs.push(await sweepDeadline(jobId, job))
    }
    return jobs
  }

  // One-shot answer acceptance. `providedTokenHash` is the SHA-256 of the
  // token the caller presented — comparison is timing-safe against the stored
  // hash. Returns { disposition, job } where disposition is one of
  // accepted | late | invalid | missing | unanswerable.
  async function submitAnswer({ jobId, providedTokenHash, body, mode }) {
    assertJobId(jobId)
    const bytes = Buffer.byteLength(body, 'utf8')
    if (bytes > MAX_ANSWER_BYTES) {
      return { disposition: 'too_large', job: await readJobRaw(jobId), bytes }
    }
    return withLock(jobId, async (lock) => {
      const job = await readJobRaw(jobId)
      if (job === null) {
        // Archive even for unknown job ids — a misdirected answer is evidence,
        // but it must never create or mutate a job, and it must stay globally
        // bounded (a forged well-formed job id flood must not grow the disk).
        const orphanArchived = await archiveOrphan(jobId, body)
        return { disposition: 'missing', job: null, orphanArchived }
      }
      if (job.corrupt) {
        return { disposition: 'corrupt', job }
      }
      const expectedRevision = job.revision ?? 0
      const hasCommittedAnswer = ANSWERABLE_STATUSES.has(job.status) && existsSync(answerPath(jobId))
      const expected = typeof job.replyTokenHash === 'string' ? job.replyTokenHash : ''
      const match = expected.length === providedTokenHash.length
        && timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(providedTokenHash, 'utf8'))

      if (!match) {
        if (hasCommittedAnswer) {
          const meta = await readCommittedAnswerMeta(jobId)
          if (meta !== null) applyReconciledAnswerMeta(job, meta)
        } else if (ANSWERABLE_STATUSES.has(job.status) && typeof job.deadlineAt === 'number' && Date.now() >= job.deadlineAt) {
          job.status = 'timed_out'
          job.finishedAt = Date.now()
          pushEvent(job, 'deadline_passed')
        }
        job.invalidAttempts += 1
        pushEvent(job, 'invalid_answer_attempt')
        await writeJob(job, { lock, expectedRevision })
        if (job.invalidAttempts <= ARCHIVE_KEEP_PER_JOB) {
          lock.assertHeld()
          // Omit body text on invalid-token attempts so a misformatted routine
          // output that accidentally placed the real replyToken in the body can
          // never be persisted in plaintext on disk.
          await archiveJson(`${jobId}-invalid-${job.invalidAttempts}`, {
            at: Date.now(),
            mode: mode ?? 'success',
            bytes,
            sha256: sha256hex(body),
          })
        }
        return { disposition: 'invalid', job }
      }

      const requestedMode = mode === 'failure' ? 'failure' : 'success'

      // Helper: reconcile a half-committed answer file already on disk while
      // the canonical job record is still answerable. Preserves first-write-wins
      // AND the original committed disposition (success vs failure): an identical
      // retry matching both body and mode finishes the commit and returns
      // 'accepted'; a conflicting body, conflicting mode, or missing/mismatched
      // commit metadata reconciles conservatively without overwriting .txt and
      // archives the retry as 'late'.
      const reconcileAnswerRetry = async (targetJob, targetExpectedRev) => {
        const meta = await readCommittedAnswerMeta(jobId)
        if (meta === null) return null
        applyReconciledAnswerMeta(targetJob, meta)
        if (meta.metadataValid && meta.existingAnswer === body && meta.committedMode === requestedMode) {
          await writeJob(targetJob, { lock, expectedRevision: targetExpectedRev })
          return { disposition: 'accepted', job: targetJob, reconciled: true }
        }
        targetJob.lateAnswers += 1
        pushEvent(targetJob, 'late_answer_archived')
        await writeJob(targetJob, { lock, expectedRevision: targetExpectedRev })
        if (targetJob.lateAnswers <= ARCHIVE_KEEP_PER_JOB) {
          lock.assertHeld()
          await archiveText(`${jobId}-late-${targetJob.lateAnswers}`, body)
        }
        return { disposition: 'late', job: targetJob }
      }

      if (hasCommittedAnswer) {
        const reconciled = await reconcileAnswerRetry(job, expectedRevision)
        if (reconciled !== null) return reconciled
      }

      // The deadline is enforced inside the same lock that accepts answers:
      // a job whose deadline passed (with no already-committed answer on disk)
      // is folded to timed_out so a late answer can never resurrect it.
      if (ANSWERABLE_STATUSES.has(job.status) && typeof job.deadlineAt === 'number' && Date.now() >= job.deadlineAt) {
        job.status = 'timed_out'
        job.finishedAt = Date.now()
        pushEvent(job, 'deadline_passed')
      }
      if (!ANSWERABLE_STATUSES.has(job.status)) {
        job.lateAnswers += 1
        pushEvent(job, 'late_answer_archived')
        await writeJob(job, { lock, expectedRevision })
        if (job.lateAnswers <= ARCHIVE_KEEP_PER_JOB) {
          lock.assertHeld()
          await archiveText(`${jobId}-late-${job.lateAnswers}`, body)
        }
        return { disposition: 'late', job }
      }
      const nextStatus = requestedMode === 'failure' ? 'failed' : 'completed'
      // Re-verify lock ownership and canonical non-terminal revision right
      // before persisting the commit sidecar + creating answers/<jobId>.txt
      // exclusively (first-write-wins at the OS filesystem level, impossible
      // for a second writer to overwrite).
      await assertJobWritable(jobId, { lock, expectedRevision, nextJob: { ...job, status: nextStatus } })
      if (existsSync(answerPath(jobId))) {
        const reconciled = await reconcileAnswerRetry(job, expectedRevision)
        if (reconciled !== null) return reconciled
      }
      const commitAt = Date.now()
      lock.assertHeld()
      const commitBody = `${JSON.stringify({ jobId, mode: requestedMode, sha256: sha256hex(body), bytes, at: commitAt }, null, 2)}\n`
      let commitCreated = await writeTextExclusive(answerCommitPath(jobId), commitBody)
      if (!commitCreated && !existsSync(answerPath(jobId))) {
        // Orphaned sidecar from a writer that crashed before creating the answer body:
        // safe to retire under the verified lock because no answer references it yet.
        try {
          await retryTransientFs(async () => {
            lock.assertHeld()
            if (existsSync(answerPath(jobId))) return
            await unlink(answerCommitPath(jobId))
          })
        } catch (error) {
          if (error?.code !== 'ENOENT' && !existsSync(answerPath(jobId))) {
            throw error
          }
        }
        lock.assertHeld()
        if (!existsSync(answerPath(jobId))) {
          commitCreated = await writeTextExclusive(answerCommitPath(jobId), commitBody)
        }
      }
      lock.assertHeld()
      const answerCreated = commitCreated ? await writeTextExclusive(answerPath(jobId), body) : false
      if (!answerCreated) {
        const canonical = (await readJobRaw(jobId)) ?? job
        if (canonical && !canonical.corrupt && ANSWERABLE_STATUSES.has(canonical.status)) {
          const reconciled = await reconcileAnswerRetry(canonical, canonical.revision ?? 0)
          if (reconciled !== null) return reconciled
          // The job is still answerable and no answer file was committed on disk;
          // failing to publish the sidecar/body is a filesystem error (exit 6),
          // never a terminal "late" answer (exit 5).
          lock.assertHeld()
          const error = new Error('could not publish answer commit metadata for active job')
          error.code = 'commit_publish_failed'
          throw error
        }
        if (canonical?.corrupt) {
          return { disposition: 'corrupt', job: canonical }
        }
        if (canonical && !canonical.corrupt) {
          const canonicalRev = canonical.revision ?? 0
          canonical.lateAnswers = (canonical.lateAnswers ?? 0) + 1
          pushEvent(canonical, 'late_answer_archived')
          await writeJob(canonical, { lock, expectedRevision: canonicalRev })
          if (canonical.lateAnswers <= ARCHIVE_KEEP_PER_JOB) {
            lock.assertHeld()
            await archiveText(`${jobId}-late-${canonical.lateAnswers}`, body)
          }
        }
        return { disposition: 'late', job: canonical }
      }
      job.status = nextStatus
      job.finishedAt = commitAt
      job.answerBytes = bytes
      pushEvent(job, requestedMode === 'failure' ? 'answer_failed' : 'answer_accepted', { bytes })
      await writeJob(job, { lock, expectedRevision })
      return { disposition: 'accepted', job }
    })
  }

  async function readAnswer(jobId) {
    assertJobId(jobId)
    try {
      return await retryTransientFs(() => readFile(answerPath(jobId), 'utf8'))
    } catch {
      return null
    }
  }

  async function archiveText(name, body) {
    const safe = name.replace(/[^A-Za-z0-9_.-]/g, '_')
    await writeTextAtomic(join(archiveDir, `${safe}.txt`), body)
  }

  async function archiveJson(name, value) {
    const safe = name.replace(/[^A-Za-z0-9_.-]/g, '_')
    await writeTextAtomic(join(archiveDir, `${safe}.json`), `${JSON.stringify(value, null, 2)}\n`)
  }

  // Orphan archive with a GLOBAL bound. Counting/limits run under one global
  // lock so parallel writers to different (nonexistent) job ids cannot each
  // pass the check and then collectively blow past the cap. Returns false when
  // the body was dropped because a cap was already reached.
  const ORPHAN_LOCK = '.orphan.lock'
  async function archiveOrphan(jobId, body) {
    const lockDir = join(archiveDir, ORPHAN_LOCK)
    try {
      return await withDirLock(lockDir, async (lock) => {
        let names = []
        try { names = await readdir(archiveDir) } catch { names = [] }
        let count = 0
        let bytes = 0
        for (const name of names) {
          if (!name.endsWith('-orphan.txt')) continue
          count += 1
          try { bytes += (await stat(join(archiveDir, name))).size } catch { /* vanished */ }
        }
        const safe = jobId.replace(/[^A-Za-z0-9_.-]/g, '_')
        const target = `${safe}-orphan.txt`
        const alreadyExists = names.includes(target)
        const bodyBytes = Buffer.byteLength(body, 'utf8')
        let oldBytes = 0
        if (alreadyExists) {
          try { oldBytes = (await stat(join(archiveDir, target))).size } catch { oldBytes = 0 }
        } else if (count >= ORPHAN_MAX_FILES) {
          return false
        }
        if (bytes - oldBytes + bodyBytes > ORPHAN_MAX_BYTES) return false
        lock.assertHeld()
        await writeTextAtomic(join(archiveDir, target), body)
        return true
      }, { ...lockOptions, label: ORPHAN_LOCK })
    } catch (error) {
      if (error?.code === 'lock_timeout' || error?.code === 'lock_lost') return false
      throw error
    }
  }

  // Public per-job view — strips the token hash and other internals.
  // Deliberately omits errorDetail: the webhook's raw response body is
  // remote-controlled content and must not reach the model; it stays in the
  // redacted on-disk ledger only.
  function publicJob(job) {
    if (job === null) return null
    const view = {
      jobId: job.jobId,
      target: job.target,
      status: job.status,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      deadlineAt: job.deadlineAt,
      promptPreview: job.promptPreview,
      lateAnswers: job.lateAnswers,
      invalidAttempts: job.invalidAttempts,
    }
    if (job.requestId !== undefined) view.requestId = job.requestId
    if (job.finishedAt !== undefined) view.finishedAt = job.finishedAt
    if (job.error !== undefined) view.error = job.error
    if (job.submitAmbiguity !== undefined) view.submitAmbiguity = job.submitAmbiguity
    if (job.corrupt === true) view.corrupt = true
    if (typeof job.answerBytes === 'number' && job.answerBytes > 0) view.answerBytes = job.answerBytes
    return view
  }

  // Migrate persisted job and request records whose ownerScope matches
  // `fromScope` to `toScope`, serialized under an exclusive state-dir migration
  // lock plus each record's per-job / per-request lock. Refuses to run while an
  // old-scope bridge server or in-flight delegation reservation is active,
  // migrates requests before jobs, and verifies no `fromScope` records remain
  // afterward so an active old writer can never strand a delegation.
  async function migrateOwnerScope({ fromScope, toScope, drainWaitMs } = {}) {
    if (typeof fromScope !== 'string' || fromScope === '' || typeof toScope !== 'string' || toScope === '') {
      const error = new Error('migrateOwnerScope requires non-empty fromScope and toScope')
      error.code = 'invalid_args'
      throw error
    }
    const summary = { jobsMigrated: 0, jobsSkipped: 0, requestsMigrated: 0, requestsSkipped: 0 }
    if (fromScope === toScope) return summary
    const matchesFrom = (value) => (
      typeof value === 'string'
      && value.length === fromScope.length
      && timingSafeEqual(Buffer.from(value, 'utf8'), Buffer.from(fromScope, 'utf8'))
    )

    return withDirLock(migrationLockDir, async (migrationLock) => {
      const activeBefore = await findActiveServers({ matchingScope: fromScope })
      if (activeBefore.length > 0) {
        const pids = activeBefore.map((s) => s.pid).join(', ')
        const err = new Error(
          `cannot migrate ownerScope while an old-scope bridge server is still running on ${stateDir} (pid: ${pids}); stop the old server and drain in-flight delegations first`,
        )
        err.code = 'migration_blocked_active_server'
        throw err
      }
      const drainBudget = typeof drainWaitMs === 'number' && drainWaitMs >= 0
        ? drainWaitMs
        : Math.min(lockOptions.waitMs ?? LOCK_WAIT_MS, 5_000)
      await waitForRequestLocksToDrain(drainBudget)
      migrationLock.assertHeld()

      // Migrate request records first so any job already written before its
      // request index is guaranteed to be seen in the job pass that follows.
      let requestFiles = []
      try {
        requestFiles = await readdir(requestsDir)
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
      for (const file of requestFiles.sort()) {
        if (!file.endsWith('.json')) continue
        const key = file.slice(0, -5)
        if (!/^[0-9a-f]{64}$/.test(key)) continue
        const reqFile = join(requestsDir, file)
        const reqLock = join(requestsDir, `${key}.lock`)
        await withDirLock(reqLock, async (lock) => {
          migrationLock.assertHeld()
          let raw
          try {
            raw = await retryTransientFs(() => readFile(reqFile, 'utf8'))
          } catch (error) {
            if (error?.code === 'ENOENT') {
              summary.requestsSkipped += 1
              return
            }
            throw error
          }
          let record
          try {
            record = JSON.parse(raw)
          } catch {
            summary.requestsSkipped += 1
            return
          }
          if (
            !record
            || typeof record !== 'object'
            || !isValidRequestId(record.requestId)
            || sha256hex(record.requestId) !== key
            || !matchesFrom(record.ownerScope)
          ) {
            summary.requestsSkipped += 1
            return
          }
          const next = { ...record, ownerScope: toScope }
          lock.assertHeld()
          await writeTextAtomic(reqFile, `${JSON.stringify(next, null, 2)}\n`)
          summary.requestsMigrated += 1
        }, { ...lockOptions, label: `request-migrate:${key}` })
      }

      let jobFiles = []
      try {
        jobFiles = await readdir(jobsDir)
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
      for (const file of jobFiles.sort()) {
        if (!file.endsWith('.json')) continue
        const jobId = file.slice(0, -5)
        if (!isValidJobId(jobId)) continue
        await withLock(jobId, async (lock) => {
          migrationLock.assertHeld()
          const current = await readJobRaw(jobId)
          if (current === null || current.corrupt === true || !matchesFrom(current.ownerScope)) {
            summary.jobsSkipped += 1
            return
          }
          const next = { ...current, ownerScope: toScope }
          await writeJob(next, { lock, expectedRevision: current.revision ?? 0 })
          summary.jobsMigrated += 1
        })
      }

      // Post-pass verification: fail closed if an old-scope server started or
      // wrote new old-scope records concurrently during the migration window.
      const assertNoActiveOldServers = async () => {
        migrationLock.assertHeld()
        const activeAfter = await findActiveServers({ matchingScope: fromScope })
        if (activeAfter.length > 0) {
          const pids = activeAfter.map((s) => s.pid).join(', ')
          const err = new Error(
            `old-scope bridge server became active during migration on ${stateDir} (pid: ${pids}); stop the old server and re-run migration`,
          )
          err.code = 'migration_blocked_active_server'
          throw err
        }
      }
      await assertNoActiveOldServers()
      let remainingJobs = []
      try { remainingJobs = await readdir(jobsDir) } catch (error) { if (error?.code !== 'ENOENT') throw error }
      for (const file of remainingJobs) {
        if (!file.endsWith('.json')) continue
        const jobId = file.slice(0, -5)
        if (!isValidJobId(jobId)) continue
        const current = await readJobRaw(jobId)
        if (current !== null && current.corrupt !== true && matchesFrom(current.ownerScope)) {
          const err = new Error(
            `concurrent old-scope writer created job ${jobId} during migration on ${stateDir}; stop the old server and re-run migration`,
          )
          err.code = 'migration_concurrent_writer'
          throw err
        }
      }
      let remainingRequests = []
      try { remainingRequests = await readdir(requestsDir) } catch (error) { if (error?.code !== 'ENOENT') throw error }
      for (const file of remainingRequests) {
        if (!file.endsWith('.json')) continue
        const key = file.slice(0, -5)
        if (!/^[0-9a-f]{64}$/.test(key)) continue
        let raw
        try { raw = await retryTransientFs(() => readFile(join(requestsDir, file), 'utf8')) } catch { continue }
        let record
        try { record = JSON.parse(raw) } catch { continue }
        if (record && typeof record === 'object' && isValidRequestId(record.requestId) && sha256hex(record.requestId) === key && matchesFrom(record.ownerScope)) {
          const err = new Error(
            `concurrent old-scope writer created request record ${record.requestId} during migration on ${stateDir}; stop the old server and re-run migration`,
          )
          err.code = 'migration_concurrent_writer'
          throw err
        }
      }
      await assertNoActiveOldServers()

      return summary
    }, { ...lockOptions, label: 'owner-migration' })
  }

  return {
    ensureDirs,
    assertInitialized,
    registerServer,
    createJob,
    discardUnpublishedJob,
    settleSubmission,
    getJob,
    listJobs,
    submitAnswer,
    readAnswer,
    publicJob,
    withRequestLock,
    readRequestRaw,
    assertRequestId,
    migrateOwnerScope,
  }
}
