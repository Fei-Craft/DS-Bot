import { createHash } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { syncDir } from '../files.js'
import { previewPluginDirectory } from './preview-directory.js'
import { isManagedPath } from './managed-path.js'

const update = 'update-managed'
const restore = 'restore-managed'
const uninstall = 'uninstall-managed'
const retry = 'retry-cleanup-managed'

export function validateStorage(records) {
  const owned = new Set()
  for (const record of records) {
    const { removed, dataBots, transition, pendingCleanup, snapshot, grants } = record
    if ((removed !== undefined && typeof removed !== 'boolean') ||
      (dataBots !== undefined && (!Array.isArray(dataBots) || dataBots.some(id => typeof id !== 'string' || !id.trim()))) ||
      ((transition || pendingCleanup || removed) && grants.length) || (removed && record.components.length) ||
      (transition && (![update, restore, uninstall].includes(transition.action) || pendingCleanup ||
        (transition.action !== uninstall && !transition.candidate))) ||
      (pendingCleanup && (typeof pendingCleanup !== 'object' || (pendingCleanup.purgeData && !removed)))) {
      throw new Error('Invalid managed plugin lifecycle')
    }
    for (const name of [snapshot, transition?.candidate, pendingCleanup?.discard].filter(Boolean)) {
      if (typeof name !== 'string' || !/^snapshot-[a-zA-Z0-9]{6}$/u.test(name) || owned.has(name.toLowerCase())) {
        throw new Error('Invalid managed snapshot ownership')
      }
      owned.add(name.toLowerCase())
    }
  }
}

async function directory(path) {
  try {
    if (!await isManagedPath(path, true)) throw new Error('Unsafe managed data directory')
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

export async function legacyDataBots(root, record, botIds) {
  const ids = new Set(record.grants.filter(g => g.subject.kind === 'bot' && g.operation === 'connect').map(g => g.subject.id))
  const data = join(root, 'data')
  if (await directory(data)) {
    for (const id of botIds) {
      if (await directory(join(data, dataName(record, id)))) ids.add(id)
    }
  }
  return [...ids]
}

export function dataName(record, botId) {
  return createHash('sha256').update(JSON.stringify([record.sourceId, botId])).digest('hex')
}

export function createManagedStorage({ root, list, commit, assertWritable, stage, verify, checkGeneration }) {
  const data = join(root, 'data')

  function removalBatch() {
    let durable = process.platform === 'win32'
    return async path => {
      if (!await directory(path)) return
      // Only a real deletion depends on the preceding index rename being durable.
      // syncDir treats filesystems that cannot fsync directories (EINVAL etc.) as a
      // documented no-op while still propagating real permission and I/O errors.
      if (!durable) {
        assertWritable()
        await syncDir(root)
        durable = true
      }
      assertWritable()
      await rm(path, { recursive: true, force: true })
    }
  }

  async function discardFiles({ discard, discardBackup }, remove) {
    if (!discard) return
    await remove(join(root, discard))
    if (discardBackup) await remove(join(root, discard + '-data'))
  }

  async function removePending(record) {
    const remove = removalBatch()
    const { purgeData, backup: hasBackup } = record.pendingCleanup
    await discardFiles(record.pendingCleanup, remove)
    if (hasBackup && record.snapshot) await remove(join(root, record.snapshot + '-data'))
    if (record.removed && record.snapshot) {
      await remove(join(root, record.snapshot))
      record.snapshot = null
    }
    if (purgeData === true && await directory(data)) {
      for (const bot of record.dataBots) await remove(join(data, dataName(record, bot)))
    }
    if (purgeData === true) record.dataBots = []
    delete record.pendingCleanup
  }

  async function cleanup(records, record) {
    await removePending(record)
    await commit(records)
    return record
  }

  function abandonTransition(record) {
    const { candidate } = record.transition
    delete record.transition
    record.pendingCleanup = candidate ? { discard: candidate, discardBackup: true } : {}
  }

  async function prepare(input, signal) {
    signal?.throwIfAborted()
    assertWritable()
    const records = await list()
    const index = records.findIndex(r => r.sourceId === input.sourceId)
    const prior = records[index]
    checkGeneration(prior, input.expectedGeneration)
    const { action, fingerprint } = input
    if (typeof input.stop !== 'function') throw new Error('Missing managed cleanup')
    if (action === retry && prior.transition) abandonTransition(prior)
    if (prior.transition || (action === retry ? !prior.pendingCleanup : prior.pendingCleanup ||
      ![update, restore, uninstall].includes(action) || prior.removed !== (action === restore))) {
      throw new Error('Invalid managed plugin change')
    }
    const next = { ...prior, generation: prior.generation + 1, grants: [] }
    let dir
    if (action !== retry) {
      next.transition = { action }
      if (action !== uninstall) {
        dir = await mkdtemp(join(root, 'snapshot-'))
        next.transition.candidate = relative(root, dir)
        next.transition.fingerprint = fingerprint
      }
    }
    records[index] = next
    try {
      await commit(records, signal)
    } catch (error) {
      if (dir && !error?.published) await rm(dir, { recursive: true, force: true })
      throw error
    }
    return { records, index, prior, next, dir }
  }

  async function rollback(transaction, input, stopped) {
    const { records, index, prior, next } = transaction
    const discard = next.transition?.candidate
    const record = { ...prior, generation: next.generation, grants: [] }
    records[index] = record
    try {
      if (discard) {
        record.pendingCleanup = { discard, discardBackup: true }
        await discardFiles(record.pendingCleanup, removalBatch())
        delete record.pendingCleanup
      }
      if (stopped && !prior.removed) {
        await verify(prior)
        if (!input.terminated(prior) && !input.denied()) {
          record.grants = prior.grants.filter(g => !input.denied(g)).map(g => ({ ...g, generation: record.generation }))
        }
      }
    } catch {
      record.grants = []
    }
    if (!stopped) record.pendingCleanup ??= {}
    const changed = new Error('Managed plugin authorization changed')
    const check = () => {
      if (record.grants.length && (input.terminated(prior) || input.denied() || record.grants.some(g => input.denied(g)))) {
        throw changed
      }
    }
    for (;;) {
      try {
        return await commit(records, undefined, check)
      } catch (error) {
        if (error !== changed) throw error
        const retained = record.grants.filter(g => !input.denied(g))
        record.grants = input.terminated(prior) || input.denied() || retained.length === record.grants.length ? [] : retained
      }
    }
  }

  async function change(input, signal, serialize) {
    input = { ...input }
    const transaction = await serialize(() => prepare(input, signal))
    const { records, index, prior, next, dir } = transaction
    let stopped = false
    let published = false
    try {
      await input.stop()
      stopped = true
      return await serialize(async () => {
        signal?.throwIfAborted()
        assertWritable()
        if (input.action === retry) return cleanup(records, next)
        let record
        if (input.action === uninstall) {
          record = { ...prior, generation: next.generation, removed: true, grants: [], components: [],
            tombstones: [...prior.tombstones, ...prior.components], pendingCleanup: { purgeData: input.purgeData === true } }
        } else {
          const preview = await previewPluginDirectory(input.path, signal)
          if (relative(prior.sourcePath, preview.sourceCandidate) || preview.name !== prior.packageId ||
            preview.fingerprint !== input.fingerprint || !preview.components.length) throw new Error('Invalid managed plugin candidate')
          record = await stage({ ...next, fingerprint: input.fingerprint }, dir, records, prior, signal)
          record.pendingCleanup = { discard: prior.removed ? null : prior.snapshot, discardBackup: true, backup: true }
        }
        records[index] = record
        try {
          await commit(records, signal, () => {
            if (!record.removed && input.terminated(record)) throw new Error('Managed plugin terminated')
          })
        } catch (error) {
          if (error?.published) published = true
          throw error
        }
        published = true
        return cleanup(records, record)
      })
    } catch (error) {
      if (!published && input.action !== retry) await serialize(() => rollback(transaction, input, stopped))
      throw error
    }
  }

  async function resume(terminated, warn = () => {}) {
    const records = await list()
    // A missing index cannot establish ownership. Never sweep based on an empty fallback.
    if (!records.length) return records
    assertWritable()
    for (const record of records) {
      if (record.transition) {
        abandonTransition(record)
        await commit(records)
      }
      if (!record.removed) {
        let valid = true
        try {
          await verify(record)
        } catch {
          valid = false
          let legacy = false
          try {
            const snapshotDir = join(root, record.snapshot)
            if (await isManagedPath(snapshotDir, true)) {
              const preview = await previewPluginDirectory(snapshotDir, undefined, undefined, { includeLegacy: true })
              legacy = !relative(snapshotDir, preview.sourceCandidate) &&
                preview.legacyFingerprint === record.fingerprint &&
                preview.name === record.packageId && preview.version === record.version &&
                preview.components.length === record.components.length &&
                preview.components.every(({ type, id, dependencies }, i) => {
                  const component = record.components[i]
                  return component.type === type && component.id === id &&
                    JSON.stringify(component.dependencies) === JSON.stringify(dependencies)
                })
            }
          } catch { /* treat as modified snapshot */ }
          warn(legacy
            ? 'ds-bot: managed plugin snapshot uses legacy fingerprint; review and update to re-authorize'
            : 'ds-bot: managed plugin snapshot missing or changed; review the installation')
        }
        if (record.grants.length && (!valid || terminated(record))) {
          record.grants = []
          record.generation++
          await commit(records)
        }
        // Preserve pendingCleanup fallback copies when the committed snapshot is missing or altered.
        if (!valid) continue
      }
      if (record.pendingCleanup) {
        const pending = structuredClone(record)
        try {
          await removePending(record)
        } catch {
          Object.assign(record, pending)
          warn('ds-bot: managed plugin cleanup remains pending')
          continue
        }
        await commit(records)
      }
    }
    // A released snapshot name can be reused. Only the journal above authorizes deletion.
    const tracked = new Set(records.flatMap(record => [record.snapshot, record.pendingCleanup?.discard]))
    try {
      const entries = await readdir(root, { withFileTypes: true })
      if (entries.some(entry => entry.isDirectory() && /^snapshot-[a-zA-Z0-9]{6}$/u.test(entry.name) && !tracked.has(entry.name))) {
        warn('ds-bot: retained untracked snapshot directories; ownership is unknown')
      }
    } catch {
      warn('ds-bot: unable to list untracked snapshot directories')
    }
    return records
  }

  return { change, resume, cleanup }
}
