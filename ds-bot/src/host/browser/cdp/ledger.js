// Persistent cross-Round page ledger with versioned optimistic locking
// and Windows transient file-lock backoff. Keeps stable p1/p2 labels across
// independent browser_exec rounds and guarantees finish({ keep: false }) only
// closes tabs created during the current task.
import { randomUUID } from 'node:crypto'
import { link, mkdir, readdir, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileFlushed } from '../../files.js'

const CONFLICT_MAX_RETRIES = 8
const LOCK_MAX_RETRIES = 10
const LOCK_BASE_DELAY_MS = 20
const LOCK_MAX_DELAY_MS = 250
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const HARDLINK_UNSUPPORTED_CODES = new Set(['EXDEV', 'ENOTSUP', 'ENOSYS', 'EOPNOTSUPP'])

function sleep(ms) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function sanitizeToken(value) {
  return String(value ?? 'default').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64)
}

export function defaultBrowserInstanceId() {
  return `browser-host-${process.ppid || process.pid}`
}

export class PageLedgerStore {
  #dir
  #botId
  #browserInstanceId
  #prefix
  #state
  #writeQueue = Promise.resolve()

  constructor({
    dir,
    botId,
    browserInstanceId = defaultBrowserInstanceId(),
  }) {
    this.#dir = dir
    this.#botId = String(botId)
    this.#browserInstanceId = String(browserInstanceId)
    this.#prefix = `bot-${sanitizeToken(botId)}@${sanitizeToken(browserInstanceId)}.`
    this.#state = this.#emptyState()
  }

  get dir() { return this.#dir }
  get state() { return this.#state }

  #emptyState() {
    return {
      browserInstanceId: this.#browserInstanceId,
      botId: this.#botId,
      nextLabel: 1,
      usedLabels: [],
      releasedLabels: [],
      initialized: false,
      userControlPending: false,
      unmanagedTargets: {},
      budgetTracked: true,
      pages: {},
    }
  }

  #filePath(seq) {
    return join(this.#dir, `${this.#prefix}${seq}.json`)
  }

  async #listSeqFiles() {
    let entries
    try {
      entries = await readdir(this.#dir)
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
    const found = []
    for (const name of entries) {
      if (!name.startsWith(this.#prefix) || !name.endsWith('.json')) continue
      const numStr = name.slice(this.#prefix.length, -'.json'.length)
      if (!/^\d+$/.test(numStr)) continue
      found.push({ seq: Number.parseInt(numStr, 10), name })
    }
    found.sort((a, b) => a.seq - b.seq)
    return found
  }

  async #readLatestFromDisk() {
    let maxSeq = 0
    for (let rescan = 0; rescan < CONFLICT_MAX_RETRIES; rescan += 1) {
      const files = await this.#listSeqFiles()
      if (files.length === 0) return { seq: 0, maxSeq, state: this.#emptyState() }
      maxSeq = Math.max(maxSeq, files[files.length - 1].seq)
      let sawDeletedCandidate = false
      for (let i = files.length - 1; i >= 0; i -= 1) {
        const candidate = files[i]
        const filePath = join(this.#dir, candidate.name)
        for (let attempt = 0; attempt <= LOCK_MAX_RETRIES; attempt += 1) {
          try {
            const raw = await readFile(filePath, 'utf8')
            const parsed = JSON.parse(raw)
            if (parsed && typeof parsed === 'object' && parsed.pages && typeof parsed.pages === 'object') {
              return { seq: candidate.seq, maxSeq, state: parsed }
            }
            break
          } catch (error) {
            if (error?.code === 'ENOENT') {
              // Concurrent cleanup unlinked an older seq file after we listed it; rescan instead of resetting to seq 0.
              sawDeletedCandidate = true
              break
            }
            if (TRANSIENT_FS_CODES.has(error?.code) && attempt < LOCK_MAX_RETRIES) {
              await sleep(Math.min(LOCK_MAX_DELAY_MS, LOCK_BASE_DELAY_MS * (2 ** attempt)))
              continue
            }
            break
          }
        }
      }
      if (!sawDeletedCandidate) break
    }
    return { seq: 0, maxSeq, state: this.#emptyState() }
  }

  async load() {
    if (!this.#dir) return this.#state
    const { state } = await this.#readLatestFromDisk()
    this.#state = state
    return this.#state
  }

  /**
   * Optimistically mutate and persist the ledger using strictly increasing sequence files.
   * Retries on EEXIST (concurrent writer) and Windows transient lock errors without ever
   * rolling back to an older version.
   * @param {(state: any) => any} mutator
   */
  async update(mutator) {
    const run = async () => {
      if (!this.#dir) {
        const res = mutator(this.#state)
        return res
      }
      await mkdir(this.#dir, { recursive: true })
      for (let conflict = 0; conflict < CONFLICT_MAX_RETRIES; conflict += 1) {
        const latest = await this.#readLatestFromDisk()
        const draft = structuredClone(latest.state)
        const result = mutator(draft)
        const nextSeq = Math.max(latest.seq, latest.maxSeq ?? 0) + 1
        const targetPath = this.#filePath(nextSeq)
        const payload = JSON.stringify(draft)

        let wrote = false
        let conflicted = false
        // Stage full JSON in a private sibling temp file and atomically publish via hard link
        // so cross-process readers can never observe partial JSON while EEXIST still enforces
        // optimistic-lock conflict detection.
        const tmpPath = join(this.#dir, `${this.#prefix}${nextSeq}.${process.pid}.${randomUUID()}.tmp`)
        let staged = false
        try {
          await writeFileFlushed(tmpPath, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
          staged = true
          for (let lockAttempt = 0; lockAttempt <= LOCK_MAX_RETRIES; lockAttempt += 1) {
            try {
              await link(tmpPath, targetPath)
              wrote = true
              break
            } catch (error) {
              if (error?.code === 'EEXIST') {
                conflicted = true
                break
              }
              if (HARDLINK_UNSUPPORTED_CODES.has(error?.code)) {
                try {
                  await writeFileFlushed(targetPath, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
                  wrote = true
                  break
                } catch (fallbackErr) {
                  if (fallbackErr?.code === 'EEXIST') {
                    conflicted = true
                    break
                  }
                  if (TRANSIENT_FS_CODES.has(fallbackErr?.code) && lockAttempt < LOCK_MAX_RETRIES) {
                    await sleep(Math.min(LOCK_MAX_DELAY_MS, LOCK_BASE_DELAY_MS * (2 ** lockAttempt)))
                    continue
                  }
                  throw fallbackErr
                }
              }
              if (TRANSIENT_FS_CODES.has(error?.code) && lockAttempt < LOCK_MAX_RETRIES) {
                await sleep(Math.min(LOCK_MAX_DELAY_MS, LOCK_BASE_DELAY_MS * (2 ** lockAttempt)))
                continue
              }
              throw error
            }
          }
        } finally {
          if (staged) await unlink(tmpPath).catch(() => {})
        }

        if (conflicted) continue
        if (wrote) {
          this.#state = draft
          void this.#cleanupOldSeqFiles(nextSeq).catch(() => {})
          return result
        }
      }
      throw new Error(`PageLedger optimistic-lock write failed after ${CONFLICT_MAX_RETRIES} conflicts.`)
    }
    // Serialize intra-process updates so concurrent tab lifecycle events never race each other.
    const next = this.#writeQueue.then(run, run)
    this.#writeQueue = next.catch(() => {})
    return next
  }

  /** Wait until all queued intra-process ledger updates have flushed to disk and memory. */
  async flush() {
    await this.#writeQueue
  }

  async #cleanupOldSeqFiles(keepSeq) {
    const files = await this.#listSeqFiles()
    // Retain the previous 2 sequence files so concurrent external readers never hit ABA ENOENT.
    const minKeepSeq = Math.max(1, keepSeq - 2)
    for (const file of files) {
      if (file.seq >= minKeepSeq) continue
      await unlink(join(this.#dir, file.name)).catch(() => {})
    }
  }

  /**
   * Reconcile live targets against the ledger and assign stable labels (`p1`, `p2`, ...).
   * Pre-existing user tabs get `createdInTask: false`; tabs opened by the Bot get `createdInTask: true`.
   * @param {Array<{ targetId: string, url?: string, openedBy?: 'agent' | 'user' | 'unknown', createdInTask?: boolean }>} liveTargets
   */
  async syncTargets(liveTargets) {
    const liveIds = new Set(liveTargets.map(t => t.targetId))
    return this.update(state => {
      // Remove closed targets from pages
      for (const [label, entry] of Object.entries(state.pages)) {
        if (!liveIds.has(entry.targetId)) {
          delete state.pages[label]
          if (!state.releasedLabels.includes(label)) state.releasedLabels.push(label)
        }
      }
      const targetToLabel = new Map()
      for (const [label, entry] of Object.entries(state.pages)) {
        targetToLabel.set(entry.targetId, label)
      }
      for (const target of liveTargets) {
        const existingLabel = targetToLabel.get(target.targetId)
        if (existingLabel) {
          if (target.url !== undefined) state.pages[existingLabel].url = target.url
          if (target.overrideProvenance) {
            if (target.openedBy !== undefined) state.pages[existingLabel].openedBy = target.openedBy
            if (target.createdInTask !== undefined) state.pages[existingLabel].createdInTask = target.createdInTask
          }
          continue
        }
        const label = `p${state.nextLabel}`
        state.nextLabel += 1
        state.usedLabels.push(label)
        const openedBy = target.openedBy ?? (state.initialized ? 'agent' : 'unknown')
        const createdInTask = target.createdInTask ?? (openedBy === 'agent')
        state.pages[label] = {
          targetId: target.targetId,
          openedBy,
          createdInTask,
          ...(target.url ? { url: target.url } : {}),
        }
        targetToLabel.set(target.targetId, label)
      }
      state.initialized = true
      return targetToLabel
    })
  }

  labelForTarget(targetId) {
    for (const [label, entry] of Object.entries(this.#state.pages)) {
      if (entry.targetId === targetId) return label
    }
    return null
  }

  targetForLabel(label) {
    return this.#state.pages[label]?.targetId ?? null
  }

  listPages() {
    return Object.entries(this.#state.pages).map(([label, entry]) => ({ label, ...entry }))
  }

  taskCreatedTargetIds() {
    return Object.values(this.#state.pages)
      .filter(entry => entry.createdInTask === true)
      .map(entry => entry.targetId)
  }

  async markTaskFinished() {
    return this.update(state => {
      for (const entry of Object.values(state.pages)) {
        entry.createdInTask = false
      }
    })
  }
}
