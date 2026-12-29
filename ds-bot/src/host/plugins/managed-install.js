import { isDeepStrictEqual } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { CONNECTOR_IDS, validateCapabilityName } from '../capabilities.js'
import { previewPluginDirectory } from './preview-directory.js'
import { syncDir } from '../files.js'
import { stagePlugin } from './managed-snapshot.js'
import { createManagedStorage, legacyDataBots, validateStorage } from './managed-storage.js'
import { canonicalParentPath, isManagedPath } from './managed-path.js'

const writers = new Map()
function serialize(root, operation) {
  const key = process.platform === 'win32' ? root.toLowerCase() : root
  const previous = writers.get(key) ?? Promise.resolve()
  const next = previous.then(operation, operation)
  writers.set(key, next)
  return next.finally(() => {
    if (writers.get(key) === next) writers.delete(key)
  })
}

function contains(parent, child) {
  const path = relative(parent, child)
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
}

function componentsFor(preview, sourceId, records, occupied) {
  const known = new Map()
  const owners = new Map()
  for (const record of records) {
    for (const item of [...record.components, ...record.tombstones]) {
      known.set(item.key, item)
      owners.set(item.shortName, item.key)
    }
  }
  for (const { id, owner } of occupied) owners.set(id.toLowerCase(), owner)
  for (const id of CONNECTOR_IDS) owners.set(id, 'connector')
  return preview.components.map(({ type, id, dependencies }) => {
    const key = JSON.stringify([sourceId, preview.name, type, id])
    const previous = known.get(key)
    const owner = type === 'preset' ? undefined : owners.get(id.toLowerCase())
    let conflict = owner && owner !== key ? owner : null
    let shortName = previous?.shortName
    if (shortName) {
      if (owners.get(shortName) !== key) conflict = owners.get(shortName)
    } else {
      try {
        if (type !== 'preset' && !conflict && validateCapabilityName(id) === id) shortName = id
      } catch {
      }
      if (!shortName) {
        const base = 'plugin-' + createHash('sha256').update(key).digest('hex').slice(0, 16)
        shortName = base
        let suffix = 0
        while (owners.has(shortName)) shortName = base + '-' + ++suffix
      }
      owners.set(shortName, key)
    }
    return { type, id, key, shortName: validateCapabilityName(shortName), dependencies, owner: sourceId, conflict }
  })
}

function validGrant(record, grant) {
  return grant?.revision === record.fingerprint && grant.generation === record.generation &&
    record.components.some(c => (c.type === 'skill' || c.type === 'mcp') && !c.conflict && c.key === grant.component) &&
    ['bot', 'app'].includes(grant.subject?.kind) &&
    [grant.subject.id, grant.operation, grant.target, grant.purpose].every(v => typeof v === 'string' && v.trim())
}

function validateRecords(records) {
  validateStorage(records)
  const sources = new Set()
  const names = new Set()
  const keys = new Set()
  const reserved = new Set()
  for (const record of records) {
    const { sourceId, sourcePath, packageId, snapshot, generation, components, tombstones, grants } = record
    if (!sourceId || sources.has(sourceId) || !isAbsolute(sourcePath) || !packageId ||
      (!(record.removed && snapshot === null) && !/^snapshot-[a-z0-9]{6}$/iu.test(snapshot)) || !Number.isSafeInteger(generation) || generation < 1 ||
      !Array.isArray(components) || !Array.isArray(tombstones) || !Array.isArray(grants) ||
      !grants.every(grant => validGrant(record, grant))) throw new Error('Invalid managed plugin record')
    sources.add(sourceId)
    for (const item of [...components, ...tombstones]) {
      if (item.owner !== sourceId || item.key !== JSON.stringify([sourceId, packageId, item.type, item.id]) ||
        keys.has(item.key) || names.has(item.shortName) || validateCapabilityName(item.shortName, reserved) !== item.shortName) {
        throw new Error('Invalid managed component ownership')
      }
      keys.add(item.key)
      names.add(item.shortName)
    }
  }
}

function checkGeneration(record, expected) {
  if (!record || record.generation !== expected) throw new Error('Stale plugin generation')
}

export function createManagedInstallStore({ root, assertWritable, occupied = async () => [], botIds = () => [] }) {
  if (!isAbsolute(root)) throw new Error('Expected absolute managed plugin directory')
  root = resolve(root)
  const withRoot = operation => async (...args) => {
    const canonical = await canonicalParentPath(root)
    return storeAt({ root: canonical, assertWritable, occupied, botIds })[operation](...args)
  }
  return {
    list: withRoot('list'), change: withRoot('change'), resume: withRoot('resume'), install: withRoot('install'),
    setGrants: withRoot('setGrants'), resolveComponent: withRoot('resolveComponent'), recover: withRoot('recover'),
  }
}

function storeAt({ root, assertWritable, occupied, botIds }) {
  const index = join(root, 'index.json')

  async function list() {
    let text
    try {
      if (!await isManagedPath(root, true) || !await isManagedPath(index, false)) throw new Error('Unsafe managed plugin index')
      text = await readFile(index, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return []
      throw error
    }
    const { format, records } = JSON.parse(text)
    if (format !== 1 || !Array.isArray(records)) {
      throw new Error('Invalid managed plugin index')
    }
    validateRecords(records)
    for (const record of records) {
      record.removed ??= false
      record.dataBots ??= await legacyDataBots(root, record, botIds())
    }
    return records
  }

  async function commit(records, signal, check) {
    validateRecords(records)
    const temp = index + '.' + randomUUID()
    assertWritable()
    if (!await isManagedPath(root, true)) throw new Error('Unsafe managed plugin directory')
    let renamed = false
    try {
      assertWritable()
      await writeFile(temp, JSON.stringify({ format: 1, records }), { flag: 'wx', mode: 0o600, flush: true, signal })
      signal?.throwIfAborted()
      assertWritable()
      check?.()
      await rename(temp, index)
      renamed = true
      // Persist the directory entry for index.json before callers release the lock or
      // remove the old snapshot, so a power loss cannot resurrect prior grants.
      await syncDir(root)
    } catch (error) {
      if (!renamed) await rm(temp, { force: true })
      else if (error && typeof error === 'object') error.published = true
      throw error
    }
  }

  async function install({ path, fingerprint, sourceId, confirmMigration, expectedGeneration, stop }, signal, runSerial) {
    // Phase 1 runs inside the root write serializer, but stop() must run outside it
    // because mount teardown can itself resolve components on this serializer.
    const staged = await runSerial(async () => {
      signal?.throwIfAborted()
      assertWritable()
      const records = await list()
      const preview = await previewPluginDirectory(path, signal)
      if (preview.fingerprint !== fingerprint) throw new Error('Plugin changed since preview')
      if (!preview.components.length) throw new Error('No usable components')
      const sourcePath = preview.sourceCandidate
      if (contains(sourcePath, root) || contains(root, sourcePath)) throw new Error('Unsafe managed plugin source')
      const samePath = records.find(item => !relative(item.sourcePath, sourcePath))
      const prior = sourceId === undefined ? samePath : records.find(item => item.sourceId === sourceId)
      if (sourceId !== undefined && !prior) throw new Error('Unknown plugin source')
      if (prior?.removed || prior?.transition || prior?.pendingCleanup) throw new Error('Managed plugin requires recovery')
      if (prior && prior.packageId !== preview.name) throw new Error('Plugin package identity changed')
      if (samePath && prior !== samePath) throw new Error('Plugin source already registered')
      if (expectedGeneration !== undefined) checkGeneration(prior, expectedGeneration)
      if (prior && samePath && prior.fingerprint === fingerprint) {
        try {
          await verify(prior, signal)
          return { record: prior }
        } catch (error) {
          signal?.throwIfAborted()
          if (!sourceId || expectedGeneration === undefined) throw error
        }
      }
      if (prior) {
        if (!sourceId) throw new Error('Use the original plugin sourceId')
        if (!samePath && confirmMigration !== true) throw new Error('Confirm plugin source migration')
        checkGeneration(prior, expectedGeneration)
      }
      sourceId = prior?.sourceId ?? randomUUID()
      assertWritable()
      await mkdir(root, { recursive: true, mode: 0o700 })
      if (!await isManagedPath(root, true)) throw new Error('Unsafe managed plugin directory')
      const dir = await mkdtemp(join(root, 'snapshot-'))
      let record
      try {
        record = await stage({ sourcePath, sourceId, fingerprint, generation: (prior?.generation ?? 0) + 1 },
          dir, records, prior, signal)
        if (prior) {
          record.pendingCleanup = { discard: prior.snapshot, discardBackup: true }
          records[records.indexOf(prior)] = record
        }
        else records.push(record)
        await commit(records, signal)
      } catch (error) {
        if (!error?.published) await rm(dir, { recursive: true, force: true })
        throw error
      }
      return { records, record, prior, cleanup: () => runSerial(() => storage.cleanup(records, record)) }
    })
    if (!staged.prior) return staged.record
    // The committed G+1 record has grants: [] and pendingCleanup, so managed.enabled is
    // already false. Drain live mounts before deleting prior.snapshot; if draining fails,
    // keep pendingCleanup on disk for retry-cleanup-managed rather than racing live processes.
    if (typeof stop === 'function') await stop(staged.prior.sourceId)
    // Cleanup runs inside the root serializer; lifecycle lock is still held by our caller.
    return staged.cleanup()
  }

  async function stage({ sourcePath, sourceId, fingerprint, generation }, dir, records, prior, signal) {
    await stagePlugin(sourcePath, dir, signal)
    const staged = await previewPluginDirectory(dir, signal)
    if (staged.fingerprint !== fingerprint) throw new Error('Plugin changed since preview')
    const components = componentsFor(staged, sourceId, records, await occupied())
    const live = new Set(components.map(item => item.key))
    const tombstones = prior ? [...prior.tombstones, ...prior.components].filter(item => !live.has(item.key)) : []
    return {
      removed: false, dataBots: prior?.dataBots ?? [],
      sourceId, sourcePath, packageId: staged.name, version: staged.version, fingerprint,
      generation, snapshot: relative(root, dir), components, tombstones, grants: [],
    }
  }

  async function setGrants({ sourceId, expectedGeneration, grants }, signal) {
    signal?.throwIfAborted()
    assertWritable()
    if (!Array.isArray(grants)) throw new Error('Expected plugin grants')
    const records = await list()
    const record = records.find(item => item.sourceId === sourceId)
    checkGeneration(record, expectedGeneration)
    if (record.transition || record.pendingCleanup || record.removed) throw new Error('Managed plugin unavailable')
    // Revoking access must remain possible even when the installed snapshot is broken.
    const reduction = grants.length < record.grants.length && grants.every(grant =>
      record.grants.some(old => isDeepStrictEqual(grant, { ...old, generation: record.generation + 1 })))
    if (grants.length && !reduction) await verify(record, signal)
    record.dataBots = [...new Set([...record.dataBots, ...grants.filter(g => g?.subject?.kind === 'bot' && g.operation === 'connect').map(g => g.subject.id)])]
    record.grants = grants
    record.generation++
    await commit(records, signal)
    return record
  }

  async function verify(record, signal, onTemplate) {
    const directory = join(root, record.snapshot)
    if (!await isManagedPath(directory, true)) throw new Error('Unsafe managed plugin directory')
    const preview = await previewPluginDirectory(directory, signal, undefined, onTemplate)
    if (relative(directory, preview.sourceCandidate) || preview.fingerprint !== record.fingerprint || preview.name !== record.packageId || preview.version !== record.version ||
      preview.components.length !== record.components.length || preview.components.some(({ type, id, dependencies }, i) => {
        const component = record.components[i]
        return component.type !== type || component.id !== id || JSON.stringify(component.dependencies) !== JSON.stringify(dependencies)
      })) throw new Error('Managed plugin snapshot changed')
    return { directory, preview }
  }

  async function resolveComponent(key, signal, { collectDefinitions = false } = {}) {
    for (const record of await list()) {
      if (record.transition || record.pendingCleanup || record.removed) continue
      const component = record.components.find(c => c.key === key)
      if (!component || component.conflict) continue
      const definitions = collectDefinitions ? new Map() : undefined
      const { directory, preview } = await verify(record, signal, definitions ? (id, definition) => definitions.set(id, definition) : undefined)
      if ((await occupied()).some(entry => entry.id.toLowerCase() === component.shortName)) return null
      return {
        directory,
        component,
        revision: record.fingerprint,
        generation: record.generation,
        grants: structuredClone(record.grants),
        preview,
        ...(definitions ? { definitions } : {}),
      }
    }
    return null
  }

  async function recover(signal) {
    const records = await list()
    for (const record of records) {
      signal?.throwIfAborted()
      if (!record.removed) await verify(record, signal)
    }
    return records
  }

  const storage = createManagedStorage({ root, list, commit, assertWritable, stage, verify, checkGeneration })
  // Lifecycle writers remain ordered while stop drains mounts that may themselves resolve components.
  const lifecycle = operation => serialize(join(root, 'lifecycle'), operation)
  const write = operation => lifecycle(() => serialize(root, operation))
  return {
    list,
    change: (input, signal) => lifecycle(() => storage.change(input, signal, fn => serialize(root, fn))),
    resume: (terminated, warn) => write(() => storage.resume(terminated, warn)),
    install: (input, signal) => lifecycle(() => install(input, signal, fn => serialize(root, fn))),
    setGrants: (input, signal) => write(() => setGrants(input, signal)),
    resolveComponent: (key, signal, options) => serialize(root, () => resolveComponent(key, signal, options)),
    recover: signal => write(() => recover(signal)),
  }
}
