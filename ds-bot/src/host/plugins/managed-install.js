import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { CONNECTOR_IDS, validateCapabilityName } from '../capabilities.js'
import { nextPluginGeneration } from '../feature-plugin-authorization.js'
import { replaceFile, syncDir } from '../files.js'
import { previewPluginDirectory } from './preview-directory.js'
import { stagePlugin } from './managed-snapshot.js'

const writers = new Map()
// Match libuv's six ASCII characters exactly, including during orphan cleanup.
const snapshotName = /^snapshot-[A-Za-z0-9]{6}$/u
const tempIndexName = /^index\.json\.[0-9a-f-]{36}$/iu
const pathKey = path => process.platform === 'win32' ? path.toLowerCase() : path
function serialize(root, operation) {
  const key = pathKey(root)
  const previous = writers.get(key) ?? Promise.resolve()
  const next = previous.then(operation, operation)
  writers.set(key, next)
  return next.finally(() => {
    if (writers.get(key) === next) writers.delete(key)
  })
}

async function canonicalParent(path) {
  try {
    return await realpath(path)
  } catch (error) {
    const parent = dirname(path)
    if (error.code !== 'ENOENT' || parent === path) throw error
    return join(await canonicalParent(parent), basename(path))
  }
}

function contains(parent, child) {
  const path = relative(parent, child)
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
}

function componentsFor(preview, sourceId, records, occupied) {
  const known = new Map()
  const owners = new Map()
  const ids = new Map()
  for (const record of records) {
    for (const item of [...record.components, ...record.tombstones]) {
      known.set(item.key, item)
      owners.set(item.shortName, item.key)
    }
  }
  for (const item of known.values()) {
    const id = item.id.toLowerCase()
    const current = known.get(ids.get(id))
    if (!current || (known.get(current.conflict)?.id.toLowerCase() === id &&
      known.get(item.conflict)?.id.toLowerCase() !== id)) ids.set(id, item.key)
  }
  for (const { id, owner } of occupied) owners.set(id.toLowerCase(), owner)
  for (const id of CONNECTOR_IDS) owners.set(id, 'connector')
  return preview.components.map(({ type, id, dependencies }) => {
    const key = JSON.stringify([sourceId, preview.name, type, id])
    const previous = known.get(key)
    const foldedId = id.toLowerCase()
    const owner = owners.get(foldedId) ?? ids.get(foldedId)
    let conflict = owner && owner !== key ? owner : null
    let shortName = previous?.shortName
    if (shortName) {
      if (owners.get(shortName) !== key) conflict = owners.get(shortName)
      validateCapabilityName(shortName, new Set())
    } else {
      try {
        if (!conflict && validateCapabilityName(id) === id) shortName = id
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
    if (!ids.has(foldedId)) ids.set(foldedId, key)
    return { type, id, key, shortName, dependencies, owner: sourceId, conflict }
  })
}

// Check whether installing `preview` as a fresh managed source would collide
// with any active or tombstoned component owned by `records`.
export function hasManagedComponentCollision(preview, records) {
  const known = new Set()
  for (const record of records) {
    for (const item of [...record.components, ...record.tombstones]) known.add(item.key)
  }
  const freshId = `preview:${randomUUID()}`
  return componentsFor(preview, freshId, records, []).some(item => item.conflict && known.has(item.conflict))
}

function validGrant(record, grant) {
  return grant?.revision === record.fingerprint && grant.generation === record.generation &&
    record.components.some(c => !c.conflict && c.key === grant.component) &&
    ['bot', 'app'].includes(grant.subject?.kind) &&
    [grant.subject.id, grant.operation, grant.target, grant.purpose].every(v => typeof v === 'string' && v.trim())
}

function validateRecords(records) {
  const sources = new Set()
  const names = new Set()
  const keys = new Set()
  const reserved = new Set()
  for (const record of records) {
    const { sourceId, sourcePath, packageId, snapshot, generation, components, tombstones, grants } = record
    if (!sourceId || sources.has(sourceId) || !isAbsolute(sourcePath) || !packageId ||
      typeof snapshot !== 'string' || !snapshotName.test(snapshot) || !Number.isSafeInteger(generation) || generation < 1 ||
      !Array.isArray(components) || !Array.isArray(tombstones) || !Array.isArray(grants) ||
      !grants.every(grant => validGrant(record, grant))) throw new Error('Invalid managed plugin record')
    sources.add(sourceId)
    for (const item of [...components, ...tombstones]) {
      if (item.owner !== sourceId || item.key !== JSON.stringify([sourceId, packageId, item.type, item.id]) ||
        (item.conflict !== null && typeof item.conflict !== 'string') ||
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

export function createManagedInstallStore({ root, assertWritable, occupied = async () => [], syncIndexDirectory = syncDir, platform = process.platform }) {
  if (!isAbsolute(root)) throw new Error('Expected absolute managed plugin directory')
  const configuredRoot = resolve(root)
  const resolveRoot = async () => join(await canonicalParent(dirname(configuredRoot)), basename(configuredRoot))
  const run = async operation => {
    const root = await resolveRoot()
    return serialize(root, () => operation(root))
  }

  async function list(root) {
    const index = join(root, 'index.json')
    let text
    try {
      if (!(await lstat(root)).isDirectory() || relative(root, await realpath(root)) ||
        !(await lstat(index)).isFile()) throw new Error('Unsafe managed plugin index')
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
    return records
  }

  async function commit(root, records, signal) {
    validateRecords(records)
    const index = join(root, 'index.json')
    const temp = index + '.' + randomUUID()
    try {
      assertWritable()
      await writeFile(temp, JSON.stringify({ format: 1, records }), { flag: 'wx', mode: 0o600, flush: true, signal })
      await replaceFile(temp, index, assertWritable, { sync: true, signal })
    } catch (error) {
      await rm(temp, { force: true })
      throw error
    }
  }

  async function cleanSnapshots(root, records) {
    const referenced = new Set(records.map(record => record.snapshot.toLowerCase()))
    const referencedIds = new Set()
    let allReferencedStatted = true
    for (const record of records) {
      try {
        const stat = await lstat(join(root, record.snapshot))
        referencedIds.add(`${stat.dev}:${stat.ino}`)
      } catch {
        allReferencedStatted = false
      }
    }
    const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (entry.isFile() && tempIndexName.test(entry.name)) {
        try {
          assertWritable()
          await rm(join(root, entry.name), { force: true })
        } catch {
        }
        continue
      }
      if (!allReferencedStatted || !entry.isDirectory() || !snapshotName.test(entry.name) || referenced.has(entry.name.toLowerCase())) continue
      try {
        const stat = await lstat(join(root, entry.name))
        if (referencedIds.has(`${stat.dev}:${stat.ino}`)) continue
        assertWritable()
        await rm(join(root, entry.name), { recursive: true, force: true })
      } catch {
      }
    }
  }

  async function syncIndexDirectories(root) {
    const syncedRoot = await syncIndexDirectory(root) === true
    const parent = dirname(root)
    const syncedParent = parent === root ? true : await syncIndexDirectory(parent) === true
    return syncedRoot && syncedParent
  }

  async function syncPublished(root, record) {
    // The index is visible after rename. Flush both the managed-plugins root and
    // its parent (for first-install directory creation). Real I/O failures set
    // durabilityPending; on POSIX, an unproven directory sync (`false`) accepts the
    // best-effort publish while keeping superseded snapshots intact until durable.
    try {
      const synced = await syncIndexDirectories(root)
      return { record, canClean: synced || platform === 'win32' }
    } catch {
      return { record: { ...record, durabilityPending: true }, canClean: false }
    }
  }

  async function finishInstall(root, records, record) {
    const { record: published, canClean } = await syncPublished(root, record)
    if (canClean) await cleanSnapshots(root, records)
    return published
  }

  async function install(root, { path, fingerprint, sourceId, confirmMigration, expectedGeneration }, signal) {
    signal?.throwIfAborted()
    assertWritable()
    const records = await list(root)
    const preview = await previewPluginDirectory(path, signal)
    if (preview.fingerprint !== fingerprint) throw new Error('Plugin changed since preview')
    if (!preview.components.length) throw new Error('No usable components')
    const sourcePath = preview.canonicalSourcePath
    if (contains(sourcePath, root) || contains(root, sourcePath)) throw new Error('Unsafe managed plugin source')
    const samePath = records.find(item => !relative(item.sourcePath, sourcePath))
    const prior = sourceId === undefined ? samePath : records.find(item => item.sourceId === sourceId)
    if (sourceId !== undefined && !prior) throw new Error('Unknown plugin source')
    if (prior && prior.packageId !== preview.name) throw new Error('Plugin package identity changed')
    if (samePath && prior !== samePath) throw new Error('Plugin source already registered')
    if (expectedGeneration !== undefined) checkGeneration(prior, expectedGeneration)
    if (prior && samePath && prior.fingerprint === fingerprint) {
      const repairing = sourceId !== undefined && expectedGeneration !== undefined
      let verified = false
      try {
        await verify(root, prior, signal)
        verified = true
      } catch (error) {
        signal?.throwIfAborted()
        if (!repairing) throw error
      }
      if (verified) {
        if (repairing) {
          const components = componentsFor(preview, sourceId, records, await occupied())
          if (components.some((item, i) => item.conflict !== prior.components[i].conflict)) {
            prior.components = components
            // Revoke grants on newly conflicted components and bump generation to
            // fence in-flight calls; unaffected components with the same verified
            // fingerprint keep their user-approved grants at the new generation.
            prior.generation = nextPluginGeneration(prior.generation)
            const available = new Set(components.filter(item => !item.conflict).map(item => item.key))
            prior.grants = prior.grants.filter(grant => available.has(grant.component))
              .map(grant => ({ ...grant, generation: prior.generation }))
            await commit(root, records, signal)
          }
        }
        return finishInstall(root, records, prior)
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
    if (!(await lstat(root)).isDirectory() || relative(root, await realpath(root))) throw new Error('Unsafe managed plugin directory')
    const dir = await mkdtemp(join(root, 'snapshot-'))
    let record
    try {
      await stagePlugin(sourcePath, dir, signal)
      const staged = await previewPluginDirectory(dir, signal)
      if (staged.fingerprint !== fingerprint) throw new Error('Plugin changed since preview')
      const components = componentsFor(staged, sourceId, records, await occupied())
      const live = new Set(components.map(item => item.key))
      const tombstones = prior ? [...prior.tombstones, ...prior.components].filter(item => !live.has(item.key)) : []
      record = {
        sourceId, sourcePath, packageId: staged.name, version: staged.version, fingerprint,
        generation: nextPluginGeneration(prior?.generation ?? 0), snapshot: relative(root, dir), components, tombstones, grants: [],
      }
      if (prior) records[records.indexOf(prior)] = record
      else records.push(record)
      await commit(root, records, signal)
    } catch (error) {
      await rm(dir, { recursive: true, force: true })
      throw error
    }
    return finishInstall(root, records, record)
  }

  // Callers bind every grant to the next published generation (expectedGeneration + 1)
  // so stale-generation grants fail closed during validation.
  async function setGrants(root, { sourceId, expectedGeneration, grants }, signal) {
    signal?.throwIfAborted()
    assertWritable()
    if (!Array.isArray(grants)) throw new Error('Expected plugin grants')
    const records = await list(root)
    const record = records.find(item => item.sourceId === sourceId)
    checkGeneration(record, expectedGeneration)
    const nextGeneration = nextPluginGeneration(record.generation)
    if (grants.length) {
      await verify(root, record, signal)
      const currentOccupied = new Set((await occupied()).map(entry => entry.id.toLowerCase()))
      for (const grant of grants) {
        const component = record.components.find(item => !item.conflict && item.key === grant?.component)
        if (!component) continue
        const names = [component.id.toLowerCase(), component.shortName]
        if (names.some(name => CONNECTOR_IDS.has(name) || currentOccupied.has(name))) {
          throw Object.assign(new Error('Managed plugin component is conflicted'), { code: 'bot/refused' })
        }
      }
    }
    record.grants = grants
    record.generation = nextGeneration
    await commit(root, records, signal)
    return (await syncPublished(root, record)).record
  }

  async function verify(root, record, signal, onMcp) {
    const directory = join(root, record.snapshot)
    const preview = await previewPluginDirectory(directory, signal, onMcp)
    if (preview.fingerprint !== record.fingerprint || preview.name !== record.packageId || preview.version !== record.version ||
      preview.components.length !== record.components.length || preview.components.some(({ type, id, dependencies }, i) => {
        const component = record.components[i]
        return component.type !== type || component.id !== id || JSON.stringify(component.dependencies) !== JSON.stringify(dependencies)
      })) throw new Error('Managed plugin snapshot changed')
    return { directory, canonicalSourcePath: preview.canonicalSourcePath }
  }

  async function resolveComponent(root, key, signal) {
    for (const record of await list(root)) {
      const component = record.components.find(c => c.key === key)
      if (!component || component.conflict) continue
      const names = new Set([component.id.toLowerCase(), component.shortName])
      if ([...names].some(name => CONNECTOR_IDS.has(name)) ||
        (await occupied()).some(entry => names.has(entry.id.toLowerCase()))) return null
      let mcpServer
      const { directory, canonicalSourcePath } = await verify(root, record, signal, (id, entry) => {
        if (component.type === 'mcp' && id === component.id) mcpServer = entry
      })
      return {
        directory, component, revision: record.fingerprint, generation: record.generation,
        canonicalSourcePath,
        ...(mcpServer ? { mcpServer } : {}),
      }
    }
    return null
  }

  async function recover(root, signal) {
    signal?.throwIfAborted()
    const records = await list(root)
    for (const record of records) {
      signal?.throwIfAborted()
      await verify(root, record, signal)
    }
    let canClean = true
    if (records.length) {
      const synced = await syncIndexDirectories(root)
      canClean = synced || platform === 'win32'
    }
    if (canClean) await cleanSnapshots(root, records)
    return records
  }

  return {
    list: () => run(list),
    install: (input, signal) => run(root => install(root, input, signal)),
    setGrants: (input, signal) => run(root => setGrants(root, input, signal)),
    resolveComponent: (key, signal) => run(root => resolveComponent(root, key, signal)),
    recover: signal => run(root => recover(root, signal)),
  }
}
