import { randomUUID } from 'node:crypto'
import { join, relative, resolve } from 'node:path'
import { canonicalParentPath, isManagedPath } from './managed-path.js'
import { previewPluginDirectory } from './preview-directory.js'

// Compare literal fields locally. Arguments, headers and environment values may contain secrets.
function changedFields(before, after) {
  const changes = []
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(id) ?? {}
    const b = after.get(id) ?? {}
    const fields = ['command', 'cwd', 'url', 'type'].filter(key => a[key] !== b[key])
    for (const field of ['args', 'env', 'headers']) {
      const keys = new Set([...Object.keys(a[field] ?? {}), ...Object.keys(b[field] ?? {})])
      for (const key of keys) {
        if (a[field]?.[key] !== b[field]?.[key]) fields.push(field + '[' + key + ']')
      }
    }
    if (fields.length) changes.push(id + ' · ' + fields.join(', '))
  }
  return changes
}

function affectedBots(state, record) {
  const ids = new Set(record.grants.map(g => g.subject.id))
  const components = [...record.components, ...record.tombstones]
  const names = new Set(components.map(c => c.shortName))
  const templates = new Set(components.filter(c => c.type === 'preset').map(c => c.key))
  for (const bot of Object.values(state?.bots ?? {})) {
    if (templates.has(bot.botTemplate?.key)) ids.add(bot.id)
    for (const name of [...(bot.capabilities ?? []), ...(bot.packs ?? [])]) {
      const pack = state.capabilities?.items?.[name]
      if (names.has(name) || (pack?.kind === 'pack' && pack.items.some(id => names.has(id)))) ids.add(bot.id)
    }
  }
  return [...ids]
}

export async function reviewManagedChange(rt, record, change, terminated, signal) {
  const restore = change === 'restore-managed'
  if (restore !== !!record.removed || !['update-managed', 'uninstall-managed', 'restore-managed'].includes(change)) {
    throw new Error('Invalid managed plugin change')
  }
  const previous = new Map()
  const candidate = new Map()
  let before = null
  let after = null
  if (!restore) {
    try {
      const root = await canonicalParentPath(resolve(rt.home, 'managed-plugins'))
      if (!await isManagedPath(root, true)) throw new Error('Unsafe managed plugin directory')
      const path = join(root, record.snapshot)
      if (!await isManagedPath(path, true)) throw new Error('Unsafe managed plugin snapshot')
      const { legacyFingerprint, ...preview } = await previewPluginDirectory(path, signal, (id, server) => previous.set(id, server), { includeLegacy: true })
      before = preview
      if (before.fingerprint !== record.fingerprint && legacyFingerprint !== record.fingerprint) throw new Error('Managed plugin snapshot changed')
    } catch (error) {
      if (change !== 'uninstall-managed') throw error
      signal?.throwIfAborted()
      before = null
      previous.clear()
    }
  }
  if (change !== 'uninstall-managed') {
    after = await previewPluginDirectory(record.sourcePath, signal, (id, server) => candidate.set(id, server))
    if (relative(record.sourcePath, after.sourceCandidate)) {
      throw new Error('Managed plugin source path changed')
    }
    if (after.name !== record.packageId || !after.components.length ||
      terminated({ ...record, version: after.version, fingerprint: after.fingerprint })) {
      throw new Error('Invalid or terminated managed plugin candidate')
    }
  }
  const matches = record.tombstones.filter(item => after?.components.some(c => c.type === item.type && c.id === item.id))
    .map(item => item.shortName)
  return { before, after, changes: changedFields(previous, candidate), matches, token: randomUUID(),
    grants: structuredClone(record.grants), bots: affectedBots(rt.state, record), dataBots: record.dataBots ?? [] }
}
