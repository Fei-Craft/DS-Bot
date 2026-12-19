// Persistent per-job ledger.
//
// Layout inside the state directory:
//   jobs/<jobId>.json              one canonical record per job, atomically replaced
//   jobs/<jobId>.lock/             cross-process mkdir mutex around every mutation
//   answers/<jobId>.txt            the one accepted answer body (first write wins)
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
import { createHash, timingSafeEqual } from 'node:crypto'
import { mkdirSync, rmdirSync, statSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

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

async function writeTextAtomic(path, text, mode = 0o600) {
  const temp = `${path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`
  try {
    await writeFile(temp, text, { encoding: 'utf8', mode })
    await retryTransientFs(() => rename(temp, path))
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

export function createLedger({ stateDir, redact: redactFn }) {
  const redact = typeof redactFn === 'function' ? redactFn : (text) => String(text ?? '')
  const jobsDir = join(stateDir, 'jobs')
  const answersDir = join(stateDir, 'answers')
  const archiveDir = join(stateDir, 'archive')
  const requestsDir = join(stateDir, 'requests')

  async function ensureDirs() {
    await mkdir(stateDir, { recursive: true, mode: 0o700 })
    await mkdir(jobsDir, { recursive: true, mode: 0o700 })
    await mkdir(answersDir, { recursive: true, mode: 0o700 })
    await mkdir(archiveDir, { recursive: true, mode: 0o700 })
    await mkdir(requestsDir, { recursive: true, mode: 0o700 })
  }

  const jobPath = (jobId) => join(jobsDir, `${jobId}.json`)
  const lockPath = (jobId) => join(jobsDir, `${jobId}.lock`)
  const answerPath = (jobId) => join(answersDir, `${jobId}.txt`)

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

  // --- cross-process mkdir mutex ------------------------------------------
  // mkdir is atomic on every platform: exactly one creator wins. A holder that
  // dies mid-mutation leaves the directory behind, so a lock untouched for
  // LOCK_STALE_MS is broken — a small risk of overlap beats a permanent wedge.
  async function withLock(lockKey, fn) {
    const dir = lockPath(lockKey)
    const started = Date.now()
    let held = false
    while (!held) {
      try {
        mkdirSync(dir)
        held = true
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
        try {
          const info = statSync(dir)
          if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
            rmdirSync(dir)
            continue
          }
        } catch { /* lock vanished between stat and break — just retry */ }
        if (Date.now() - started > LOCK_WAIT_MS) {
          const timeout = new Error(`timed out acquiring the ledger lock for ${lockKey}`)
          timeout.code = 'lock_timeout'
          throw timeout
        }
        await sleep(LOCK_RETRY_MS)
      }
    }
    try {
      return await fn()
    } finally {
      try { rmdirSync(dir) } catch { /* broken by the stale sweeper */ }
    }
  }

  // --- requestId idempotency records ---------------------------------------
  // requests/<requestId>.json holds { requestId, contentDigest, jobId|null,
  // createdAt }. The record is written inside the request lock BEFORE the
  // webhook POST, so a concurrent or post-crash retry can never produce a
  // second submission for the same logical delegation.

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

  // Execute `fn` holding the per-requestId mutex. `fn(existing, saveRecord)`
  // receives the dedupe record or null plus an in-section persistence helper.
  // The delegate path persists the record BEFORE the webhook POST through
  // saveRecord, so a crash mid-POST can never lead to a second submission:
  // any retry finds the record and deduplicates onto the original job.
  async function withRequestLock(requestId, fn) {
    assertRequestId(requestId)
    const dir = requestLockPath(requestId)
    const started = Date.now()
    let held = false
    while (!held) {
      try {
        mkdirSync(dir)
        held = true
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
        try {
          const info = statSync(dir)
          if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
            rmdirSync(dir)
            continue
          }
        } catch { /* gone — retry */ }
        if (Date.now() - started > LOCK_WAIT_MS) {
          const timeout = new Error(`timed out acquiring the request lock for ${requestId}`)
          timeout.code = 'lock_timeout'
          throw timeout
        }
        await sleep(LOCK_RETRY_MS)
      }
    }
    try {
      const existing = await readRequestRaw(requestId)
      const saveRecord = async (record) => {
        await writeTextAtomic(requestPath(requestId), `${JSON.stringify(record, null, 2)}\n`)
      }
      return await fn(existing, saveRecord)
    } finally {
      try { rmdirSync(dir) } catch { /* broken by the stale sweeper */ }
    }
  }

  async function writeJob(job) {
    job.updatedAt = Date.now()
    await writeTextAtomic(jobPath(job.jobId), `${JSON.stringify(job, null, 2)}\n`)
  }

  // Create the initial record. MUST be called before the webhook POST so a
  // crash mid-submit still leaves evidence of exactly one submission attempt.
  async function createJob({ jobId, target, prompt, tokenHash, deadlineAt, createdBy, requestId }) {
    assertJobId(jobId)
    const now = Date.now()
    const job = {
      version: 1,
      jobId,
      requestId: typeof requestId === 'string' ? requestId : undefined,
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
    return withLock(jobId, async () => {
      const existing = await readJobRaw(jobId)
      if (existing !== null) {
        const error = new Error('job id already exists')
        error.code = 'job_exists'
        throw error
      }
      await writeJob(job)
      return job
    })
  }

  function pushEvent(job, event, extra = {}) {
    job.history.push({ at: Date.now(), event, ...extra })
    if (job.history.length > 40) job.history.splice(0, job.history.length - 40)
  }

  // Record the verdict of the one submission POST. accepted → waiting,
  // rejected → failed (terminal), uncertain → unknown (answerable).
  async function settleSubmission(jobId, outcome) {
    assertJobId(jobId)
    return withLock(jobId, async () => {
      const job = await readJobRaw(jobId)
      if (job === null || job.corrupt || job.status !== 'submitted') return job
      if (outcome.outcome === 'accepted') {
        job.status = 'waiting'
        pushEvent(job, 'submit_accepted', { httpStatus: outcome.status })
      } else if (outcome.outcome === 'rejected') {
        job.status = 'failed'
        job.error = redact(`submission rejected with HTTP ${outcome.status}`).slice(0, 200)
        if (outcome.preview) job.errorDetail = redact(outcome.preview).slice(0, BODY_PREVIEW_CHARS)
        job.finishedAt = Date.now()
        pushEvent(job, 'submit_rejected', { httpStatus: outcome.status })
      } else {
        job.status = 'unknown'
        job.submitAmbiguity = redact(outcome.error ?? `HTTP ${outcome.status ?? 'unknown'}`).slice(0, 200)
        if (outcome.preview) job.submitAmbiguityDetail = redact(outcome.preview).slice(0, BODY_PREVIEW_CHARS)
        pushEvent(job, 'submit_uncertain', { httpStatus: outcome.status ?? null })
      }
      await writeJob(job)
      return job
    })
  }

  // Lazily fold a job whose deadline passed into timed_out. Returns the job
  // unchanged when no transition applies. Safe to call on every read.
  async function sweepDeadline(jobId, job) {
    if (job === null || job.corrupt) return job
    if (!ANSWERABLE_STATUSES.has(job.status)) return job
    const now = Date.now()
    const expired = typeof job.deadlineAt === 'number' && now >= job.deadlineAt
    const interrupted = job.status === 'submitted' && now - job.updatedAt > SUBMIT_INTERRUPTED_MS
    if (!expired && !interrupted) return job
    return withLock(jobId, async () => {
      const fresh = await readJobRaw(jobId)
      if (fresh === null || fresh.corrupt || !ANSWERABLE_STATUSES.has(fresh.status)) return fresh ?? job
      const freshNow = Date.now()
      if (typeof fresh.deadlineAt === 'number' && freshNow >= fresh.deadlineAt) {
        fresh.status = 'timed_out'
        fresh.finishedAt = freshNow
        pushEvent(fresh, 'deadline_passed')
        await writeJob(fresh)
        return fresh
      }
      if (fresh.status === 'submitted' && freshNow - fresh.updatedAt > SUBMIT_INTERRUPTED_MS) {
        fresh.status = 'unknown'
        fresh.submitAmbiguity = 'submission interrupted: no verdict was recorded within 30s'
        pushEvent(fresh, 'submit_interrupted')
        await writeJob(fresh)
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
    return withLock(jobId, async () => {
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
      // The deadline is enforced inside the same lock that accepts answers:
      // a job whose deadline passed is folded to timed_out before any token
      // check, so a valid answer can never resurrect it and a forged one is
      // still documented — deterministically, regardless of sweep timing.
      if (ANSWERABLE_STATUSES.has(job.status) && typeof job.deadlineAt === 'number' && Date.now() >= job.deadlineAt) {
        job.status = 'timed_out'
        job.finishedAt = Date.now()
        pushEvent(job, 'deadline_passed')
      }
      const expected = typeof job.replyTokenHash === 'string' ? job.replyTokenHash : ''
      const match = expected.length === providedTokenHash.length
        && timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(providedTokenHash, 'utf8'))
      if (!match) {
        job.invalidAttempts += 1
        pushEvent(job, 'invalid_answer_attempt')
        await writeJob(job)
        if (job.invalidAttempts <= ARCHIVE_KEEP_PER_JOB) {
          await archiveJson(`${jobId}-invalid-${job.invalidAttempts}`, {
            at: Date.now(),
            mode: mode ?? 'success',
            bodyPreview: redact(body).slice(0, BODY_PREVIEW_CHARS),
            bytes,
          })
        }
        return { disposition: 'invalid', job }
      }
      if (!ANSWERABLE_STATUSES.has(job.status)) {
        job.lateAnswers += 1
        pushEvent(job, 'late_answer_archived')
        await writeJob(job)
        if (job.lateAnswers <= ARCHIVE_KEEP_PER_JOB) {
          await archiveText(`${jobId}-late-${job.lateAnswers}`, body)
        }
        return { disposition: 'late', job }
      }
      await writeTextAtomic(answerPath(jobId), body)
      job.status = mode === 'failure' ? 'failed' : 'completed'
      job.finishedAt = Date.now()
      job.answerBytes = bytes
      pushEvent(job, mode === 'failure' ? 'answer_failed' : 'answer_accepted', { bytes })
      await writeJob(job)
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
    const started = Date.now()
    let held = false
    while (!held) {
      try {
        mkdirSync(lockDir)
        held = true
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
        try {
          const info = statSync(lockDir)
          if (Date.now() - info.mtimeMs > LOCK_STALE_MS) { rmdirSync(lockDir); continue }
        } catch { /* gone — retry */ }
        if (Date.now() - started > LOCK_WAIT_MS) return false
        await sleep(LOCK_RETRY_MS)
      }
    }
    try {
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
      await writeTextAtomic(join(archiveDir, target), body)
      return true
    } finally {
      try { rmdirSync(lockDir) } catch { /* broken by the stale sweeper */ }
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

  return {
    ensureDirs,
    createJob,
    settleSubmission,
    getJob,
    listJobs,
    submitAnswer,
    readAnswer,
    publicJob,
    withRequestLock,
    readRequestRaw,
    assertRequestId,
  }
}
