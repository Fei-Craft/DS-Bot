import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { previewPluginDirectory } from './preview-directory.js'
import { stagePlugin } from './managed-snapshot.js'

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
  const stat = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!stat) return false
  if (!stat.isDirectory() || relative(path, await realpath(path))) throw new Error('Unsafe managed data directory')
  return true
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

  // No candidate code runs before publication. Keep the live data untouched until then.
  async function backup(record, candidate, signal) {
    if (!record.dataBots.length || !await directory(data)) return
    for (const bot of record.dataBots) {
      const name = dataName(record, bot)
      const source = join(data, name)
      if (!await directory(source)) continue
      const copy = join(root, candidate + '-data', name)
      assertWritable()
      const parent = join(root, candidate + '-data')
      if (!await directory(parent)) await mkdir(parent, { mode: 0o700 })
      await mkdir(copy, { mode: 0o700 })
      if (!await directory(copy)) throw new Error('Missing managed data backup')
      await stagePlugin(source, copy, signal, { data: true })
    }
  }

  async function remove(path) {
    if (!await directory(path)) return
    assertWritable()
    await rm(path, { recursive: true, force: true })
  }

  async function discardFiles({ discard, discardBackup }) {
    if (!discard) return
    await remove(join(root, discard))
    if (discardBackup) await remove(join(root, discard + '-data'))
  }

  async function cleanup(records, record) {
    const { purgeData, backup: hasBackup } = record.pendingCleanup
    await discardFiles(record.pendingCleanup)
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
      if (dir) await rm(dir, { recursive: true, force: true })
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
        await discardFiles(record.pendingCleanup)
        delete record.pendingCleanup
      }
      if (stopped && !prior.removed && !transaction.backupFailed) {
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
          transaction.backupFailed = true
          await backup(prior, next.transition.candidate, signal)
          transaction.backupFailed = false
          record = await stage({ ...next, fingerprint: input.fingerprint }, dir, records, prior, signal)
          record.pendingCleanup = { discard: prior.removed ? null : prior.snapshot, backup: true }
        }
        records[index] = record
        await commit(records, signal, () => {
          if (!record.removed && input.terminated(record)) throw new Error('Managed plugin terminated')
        })
        published = true
        return cleanup(records, record)
      })
    } catch (error) {
      if (!published && input.action !== retry) await serialize(() => rollback(transaction, input, stopped))
      throw error
    }
  }

  async function resume(terminated) {
    const records = await list()
    for (const record of records) {
      if (record.transition) {
        abandonTransition(record)
        await commit(records)
      }
      if (record.pendingCleanup) {
        const pending = structuredClone(record)
        try {
          await cleanup(records, record)
        } catch {
          Object.assign(record, pending)
          continue
        }
      }
      if (!record.removed && record.grants.length) {
        try {
          if (terminated(record)) throw new Error('Managed plugin terminated')
          await verify(record)
        } catch {
          record.grants = []
          record.generation++
          await commit(records)
        }
      }
    }
    return records
  }

  return { change, resume }
}
