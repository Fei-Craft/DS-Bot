// Manifest-driven backup and workspace-safe atomic restore service for DS Bot.
// Reads STORAGE_MANIFEST to include portable entries (moveWithData && !rebuildable)
// while skipping state.lock, temporary files, rebuildable caches/SQLite indexes,
// and secrets.json (unless explicitly opted in with an archive encryption passphrase).
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { STORAGE_MANIFEST, SQLITE_SIDECAR_SUFFIXES } from './storage-manifest.js'
import { pidAlive } from './home-lock.js'
import { cleanPassphrase, decryptSecrets, encryptSecrets, isEncryptedSecretsFile } from './secrets-crypto.js'
import { replaceFile, writeFileFlushed } from './files.js'
import { createZipBuffer, normalizeZipPath, readZipBuffer, verifyZipBuffer } from '../shared/zip.js'

export const BACKUP_MANIFEST_VERSION = 1
export const BACKUP_ARCHIVE_PREFIX = 'ds-bot-'
const RESTORE_STAGE_MARK = '.ds-bot-restoring'
const LOCK_STALE_MS = 30_000

const PKG = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))

const TEMP_NAME_PATTERNS = [
  /\.tmp$/i,
  /\.tmp\./i,
  /\.replaced-/i,
  /\.broken-/i,
  /\.import\.lock$/i,
  /^\.ds-bot-/,
]

function isTempFilename(name) {
  return TEMP_NAME_PATTERNS.some(pattern => pattern.test(name))
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/**
 * Derive portable backup entries from STORAGE_MANIFEST.
 * Includes entries where `moveWithData === true && rebuildable === false`, excluding
 * `kind === 'prefix'` guards and `secrets.json` by default.
 */
export function selectPortableManifestEntries({ includeSessions = true, includeSecrets = false } = {}) {
  const excludedSubpaths = new Set()
  for (const item of STORAGE_MANIFEST) {
    if (item.rebuildable === true || item.moveWithData === false) {
      if (item.scope === 'bot-home') {
        excludedSubpaths.add(item.name)
        if (item.sqliteSidecars) {
          for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
            excludedSubpaths.add(`${item.name}${suffix}`)
          }
        }
      }
    }
  }

  const portable = []
  for (const item of STORAGE_MANIFEST) {
    if (item.kind === 'prefix') continue
    if (item.moveWithData !== true || item.rebuildable !== false) continue
    // Nested sub-entries (like memory/journal.jsonl or browser-profiles/*/cookies.json)
    // are covered by their parent directory entry unless explicitly excluded.
    if (item.name.includes('/')) continue
    if (item.scope === 'bot-home' && item.name === 'secrets.json' && !includeSecrets) continue
    if (item.scope === 'dsh-home' && item.name === 'sessions' && !includeSessions) continue
    portable.push(item)
  }

  return { portable, excludedSubpaths }
}

/**
 * Check whether another live host holds `<home>/state.lock` (active writer) or
 * whether a SQLite WAL checkpoint is currently active.
 */
export function checkBackupDeferral({ home, ownLockToken = null, readOnly = false, walActive = false, now = Date.now() } = {}) {
  if (readOnly === true) {
    return { deferred: true, reason: 'active-writer', detail: 'Host is in read-only mode; another host holds state.lock.' }
  }
  if (walActive === true) {
    return { deferred: true, reason: 'wal-checkpoint', detail: 'SQLite WAL checkpoint is currently active.' }
  }
  if (home) {
    const lockPath = join(home, 'state.lock')
    if (existsSync(lockPath)) {
      try {
        const raw = readFileSync(lockPath, 'utf8')
        const st = statSync(lockPath)
        const parsed = JSON.parse(raw)
        const isOwn = (ownLockToken && parsed?.token === ownLockToken)
          || (parsed?.host === hostname() && parsed?.pid === process.pid)
        if (!isOwn) {
          const sameHost = parsed?.host === hostname()
          const alive = sameHost
            ? pidAlive(parsed?.pid)
            : (now - st.mtimeMs < LOCK_STALE_MS)
          if (alive) {
            return {
              deferred: true,
              reason: 'active-writer',
              detail: `Another DS Bot host (pid ${parsed?.pid ?? 'unknown'}) holds state.lock.`,
            }
          }
        }
      } catch {
        // Corrupt or vanished lock file does not block offline backup.
      }
    }
    // Check for an active SQLite WAL sidecar being actively written right now (< 250ms mtime)
    const coordWal = join(home, 'coordination.sqlite-wal')
    if (existsSync(coordWal)) {
      try {
        const walStat = statSync(coordWal)
        if (walStat.size > 0 && now - walStat.mtimeMs < 150) {
          return {
            deferred: true,
            reason: 'wal-checkpoint',
            detail: 'coordination.sqlite-wal was just modified; deferring backup until checkpoint settles.',
          }
        }
      } catch { /* vanished */ }
    }
  }
  return { deferred: false }
}

/**
 * Strip machine-local `workspaceId` from a `state.json` snapshot before export.
 */
export function sanitizeStateForBackup(rawState) {
  if (rawState === null || typeof rawState !== 'object' || Array.isArray(rawState)) {
    throw new Error('state.json must be a JSON object')
  }
  const cloned = structuredClone(rawState)
  const hadWorkspaceId = Object.hasOwn(cloned, 'workspaceId')
  delete cloned.workspaceId
  return { state: cloned, hadWorkspaceId }
}

function compileExclusionMatcher(excludedSubpaths) {
  const exact = new Set()
  const patterns = []
  for (const entry of excludedSubpaths) {
    if (entry.includes('*')) {
      const regexStr = entry
        .split('*')
        .map(part => escapeRegExp(part))
        .join('[^/]+')
      patterns.push(new RegExp(`^${regexStr}$`, 'u'))
    } else {
      exact.add(entry)
    }
  }
  return relPath => exact.has(relPath) || patterns.some(re => re.test(relPath))
}

function collectDirectoryFiles(rootDir, relBase, zipPrefix, isExcluded, outEntries) {
  if (!existsSync(rootDir)) return
  const entries = readdirSync(rootDir, { withFileTypes: true })
  for (const dirent of entries) {
    if (isTempFilename(dirent.name)) continue
    if (/\.(?:sqlite(?:-wal|-shm)?|lock)$/i.test(dirent.name)) continue
    const fullPath = join(rootDir, dirent.name)
    const relPath = relBase ? `${relBase}/${dirent.name}` : dirent.name
    if (isExcluded(relPath)) continue
    if (dirent.isSymbolicLink()) continue
    if (dirent.isDirectory()) {
      collectDirectoryFiles(fullPath, relPath, zipPrefix, isExcluded, outEntries)
    } else if (dirent.isFile()) {
      const st = statSync(fullPath)
      outEntries.push({
        name: `${zipPrefix}/${relPath}`,
        data: readFileSync(fullPath),
        mtime: st.mtime,
      })
    }
  }
}

export function formatBackupFilename(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date)
  const pad = n => String(n).padStart(2, '0')
  const stamp = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  return `${BACKUP_ARCHIVE_PREFIX}${stamp}.zip`
}

/**
 * Create a verified `.zip` backup archive from `<home>` (bot-home) and `<dshHome>` (dsh-home).
 */
export async function createBackupArchive({
  home,
  dshHome = dirname(resolve(home)),
  includeSessions = true,
  includeSecrets = false,
  passphrase = '',
  ownLockToken = null,
  readOnly = false,
  walActive = false,
  skipDeferralCheck = false,
  now = new Date(),
} = {}) {
  if (!home) throw new Error('home directory is required for backup')

  if (!skipDeferralCheck) {
    const deferral = checkBackupDeferral({
      home,
      ownLockToken,
      readOnly,
      walActive,
      now: now instanceof Date ? now.getTime() : Number(now),
    })
    if (deferral.deferred) {
      return { deferred: true, reason: deferral.reason, detail: deferral.detail }
    }
  }

  if (includeSecrets) {
    cleanPassphrase(passphrase)
  }

  const { portable, excludedSubpaths } = selectPortableManifestEntries({
    includeSessions,
    includeSecrets,
  })
  const isExcluded = compileExclusionMatcher(excludedSubpaths)

  const zipEntries = []
  let botCount = 0
  let roomCount = 0
  let includedSecrets = false
  let includedSessions = false
  const strippedFields = ['workspaceId']

  for (const item of portable) {
    const baseDir = item.scope === 'dsh-home' ? dshHome : home
    const zipPrefix = item.scope === 'dsh-home' ? 'dsh-home' : 'bot-home'
    const fullPath = join(baseDir, item.name)
    if (!existsSync(fullPath)) continue
    const st = lstatSync(fullPath)
    if (st.isSymbolicLink()) continue

    if (item.scope === 'bot-home' && item.name === 'state.json' && st.isFile()) {
      const parsed = JSON.parse(readFileSync(fullPath, 'utf8'))
      const { state: sanitized } = sanitizeStateForBackup(parsed)
      botCount = Object.keys(sanitized.bots ?? {}).length
      roomCount = Object.keys(sanitized.rooms ?? {}).length
      zipEntries.push({
        name: 'bot-home/state.json',
        data: Buffer.from(`${JSON.stringify(sanitized, null, 2)}\n`, 'utf8'),
        mtime: st.mtime,
      })
      continue
    }

    if (item.scope === 'bot-home' && item.name === 'secrets.json' && st.isFile()) {
      if (!includeSecrets) continue
      const parsed = JSON.parse(readFileSync(fullPath, 'utf8'))
      let archivePayload
      if (isEncryptedSecretsFile(parsed)) {
        // Already encrypted at rest: verify the archive passphrase unlocks it and re-wrap cleanly.
        const decrypted = decryptSecrets(parsed, passphrase)
        archivePayload = encryptSecrets(decrypted, passphrase)
      } else {
        archivePayload = encryptSecrets(parsed, passphrase)
      }
      zipEntries.push({
        name: 'bot-home/secrets.json',
        data: Buffer.from(`${JSON.stringify(archivePayload, null, 2)}\n`, 'utf8'),
        mtime: st.mtime,
      })
      includedSecrets = true
      continue
    }

    if (item.kind === 'dir' && st.isDirectory()) {
      const before = zipEntries.length
      collectDirectoryFiles(fullPath, item.name, zipPrefix, isExcluded, zipEntries)
      if (item.scope === 'dsh-home' && item.name === 'sessions' && zipEntries.length > before) {
        includedSessions = true
      }
      continue
    }

    if (item.kind === 'file' && st.isFile()) {
      zipEntries.push({
        name: `${zipPrefix}/${item.name}`,
        data: readFileSync(fullPath),
        mtime: st.mtime,
      })
    }
  }

  const createdAt = (now instanceof Date ? now : new Date(now)).toISOString()
  const manifest = {
    version: BACKUP_MANIFEST_VERSION,
    format: 'ds-bot-backup-v1',
    appVersion: PKG.version,
    createdAt,
    botCount,
    roomCount,
    includesSessions: includedSessions,
    includesSecrets: includedSecrets,
    strippedFields,
    entries: zipEntries.map(entry => ({
      path: entry.name,
      bytes: Buffer.isBuffer(entry.data) ? entry.data.length : Buffer.byteLength(entry.data),
    })),
  }

  const allEntries = [
    { name: 'manifest.json', data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'), mtime: now },
    ...zipEntries,
  ]

  const buffer = createZipBuffer(allEntries)
  const verification = verifyZipBuffer(buffer)
  if (!verification.ok) {
    throw new Error(`Backup archive self-verification failed: ${verification.error}`)
  }

  return {
    deferred: false,
    filename: formatBackupFilename(now),
    buffer,
    sizeBytes: buffer.length,
    verified: true,
    manifest,
  }
}

/**
 * Merge an incoming sanitized `state.json` into an existing local `state.json`.
 * Preserves machine-local `workspaceId`, `mainBotIds`, `prefs`, and any local Bots/rooms
 * whose IDs already exist; adds non-colliding Bots/rooms/sections/capabilities from the archive
 * and reconciles `rooms.members` and `mainBotIds` references.
 */
export function mergeStates(localState, incomingState) {
  const base = localState && typeof localState === 'object' ? structuredClone(localState) : {
    version: 1,
    mainBotIds: [],
    bots: {},
    privateArchives: [],
    rooms: {},
    agents: {},
    sections: [],
    capabilities: { items: {} },
    exchanges: [],
    exchangeTurns: {},
    contextParts: {},
    prefs: {},
    revision: 0,
  }
  const src = incomingState && typeof incomingState === 'object' ? incomingState : {}

  const preservedFields = []
  if (typeof base.workspaceId === 'string' && base.workspaceId !== '') preservedFields.push('workspaceId')
  if (Array.isArray(base.mainBotIds) && base.mainBotIds.length > 0) preservedFields.push('mainBotIds')
  if (base.prefs && Object.keys(base.prefs).length > 0) preservedFields.push('prefs')

  base.bots = base.bots && typeof base.bots === 'object' ? base.bots : {}
  base.rooms = base.rooms && typeof base.rooms === 'object' ? base.rooms : {}

  const addedBots = []
  const skippedBots = []
  for (const [id, bot] of Object.entries(src.bots ?? {})) {
    if (Object.hasOwn(base.bots, id)) {
      skippedBots.push(id)
    } else {
      base.bots[id] = structuredClone(bot)
      addedBots.push(id)
    }
  }

  const addedRooms = []
  const skippedRooms = []
  for (const [id, room] of Object.entries(src.rooms ?? {})) {
    if (Object.hasOwn(base.rooms, id)) {
      skippedRooms.push(id)
    } else {
      const clonedRoom = structuredClone(room)
      if (Array.isArray(clonedRoom.members)) {
        clonedRoom.members = clonedRoom.members.filter(memberId => Object.hasOwn(base.bots, memberId))
      }
      base.rooms[id] = clonedRoom
      addedRooms.push(id)
    }
  }

  // Merge capabilities items without overwriting existing IDs.
  if (src.capabilities?.items && typeof src.capabilities.items === 'object') {
    base.capabilities = base.capabilities && typeof base.capabilities === 'object' ? base.capabilities : { items: {} }
    base.capabilities.items = base.capabilities.items && typeof base.capabilities.items === 'object' ? base.capabilities.items : {}
    for (const [id, cap] of Object.entries(src.capabilities.items)) {
      if (!Object.hasOwn(base.capabilities.items, id)) {
        base.capabilities.items[id] = structuredClone(cap)
      }
    }
  }

  // Merge sections by id.
  if (Array.isArray(src.sections)) {
    base.sections = Array.isArray(base.sections) ? base.sections : []
    const existingSectionIds = new Set(base.sections.map(s => s?.id).filter(Boolean))
    for (const section of src.sections) {
      if (section?.id && !existingSectionIds.has(section.id)) {
        base.sections.push(structuredClone(section))
        existingSectionIds.add(section.id)
      }
    }
  }

  // Ensure mainBotIds only reference valid Bots; adopt incoming mainBotIds only if local had none.
  const localMain = Array.isArray(base.mainBotIds) ? base.mainBotIds.filter(id => Object.hasOwn(base.bots, id)) : []
  if (localMain.length > 0) {
    base.mainBotIds = localMain
  } else if (Array.isArray(src.mainBotIds)) {
    base.mainBotIds = src.mainBotIds.filter(id => Object.hasOwn(base.bots, id))
  } else {
    base.mainBotIds = []
  }

  base.revision = (Number.isInteger(base.revision) ? base.revision : 0) + 1

  return {
    state: base,
    report: {
      addedBots,
      skippedBots,
      addedRooms,
      skippedRooms,
      preservedFields,
    },
  }
}

async function cleanupOrphanedRestoreStages(parentDir, baseName) {
  if (!existsSync(parentDir)) return
  const pattern = new RegExp(`^\\.${escapeRegExp(baseName)}\\.restore-\\d+(?:-[a-z0-9]+)?$`, 'u')
  const entries = await readdir(parentDir).catch(() => [])
  for (const name of entries) {
    if (pattern.test(name) && existsSync(join(parentDir, name, RESTORE_STAGE_MARK))) {
      await rm(join(parentDir, name), { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
    }
  }
}

/**
 * Atomically restore a `.zip` backup archive into `<home>` and `<dshHome>`.
 * Stages extracted files in a sibling temporary directory (`.<basename>.restore-<ts>`)
 * following `app/src/move-data.mjs`, validates everything before swapping, and leaves
 * existing data untouched if any step fails.
 */
export async function restoreBackupArchive({
  archiveBuffer,
  home,
  dshHome = dirname(resolve(home)),
  mode = 'merge',
  passphrase = '',
  ensureWorkspace = null,
  reloadHost = null,
  beforeSwapHook = null,
} = {}) {
  if (!home) throw new Error('home directory is required for restore')
  if (mode !== 'replace' && mode !== 'merge') {
    throw new Error(`Invalid restore mode "${mode}". Expected "replace" or "merge".`)
  }

  const files = readZipBuffer(archiveBuffer)
  const manifestBuf = files.get('manifest.json')
  if (!manifestBuf) {
    throw new Error('Invalid backup archive: missing manifest.json')
  }
  let manifest
  try {
    manifest = JSON.parse(manifestBuf.toString('utf8'))
  } catch {
    throw new Error('Invalid backup archive: manifest.json is not valid JSON')
  }
  if (manifest?.format !== 'ds-bot-backup-v1' && manifest?.version !== BACKUP_MANIFEST_VERSION) {
    throw new Error('Unsupported backup archive format')
  }

  const incomingStateBuf = files.get('bot-home/state.json')
  if (!incomingStateBuf) {
    throw new Error('Invalid backup archive: missing bot-home/state.json')
  }
  let incomingState
  try {
    incomingState = JSON.parse(incomingStateBuf.toString('utf8'))
  } catch {
    throw new Error('Invalid backup archive: bot-home/state.json is not valid JSON')
  }
  // Always strip any machine-local workspaceId from the archive snapshot.
  delete incomingState.workspaceId

  // Validate secrets.json if present in the archive.
  let restoredSecretsBuf = null
  const archiveSecretsBuf = files.get('bot-home/secrets.json')
  if (archiveSecretsBuf) {
    let parsedSecrets
    try {
      parsedSecrets = JSON.parse(archiveSecretsBuf.toString('utf8'))
    } catch {
      throw new Error('Invalid backup archive: bot-home/secrets.json is not valid JSON')
    }
    if (isEncryptedSecretsFile(parsedSecrets)) {
      if (typeof passphrase === 'string' && passphrase.length > 0) {
        // Verify passphrase unlocks the archive secrets before staging anything.
        decryptSecrets(parsedSecrets, passphrase)
      }
      restoredSecretsBuf = archiveSecretsBuf
    } else {
      restoredSecretsBuf = archiveSecretsBuf
    }
  }

  const resolvedHome = resolve(home)
  const resolvedDshHome = resolve(dshHome)
  const parentDir = dirname(resolvedHome)
  const homeBase = basename(resolvedHome)
  await mkdir(parentDir, { recursive: true })
  await cleanupOrphanedRestoreStages(parentDir, homeBase)

  const stageId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const stageDir = join(parentDir, `.${homeBase}.restore-${stageId}`)
  const stageBotDir = join(stageDir, 'bot-home')
  const stageDshDir = join(stageDir, 'dsh-home')
  await mkdir(stageBotDir, { recursive: true })
  await mkdir(stageDshDir, { recursive: true })

  let report = {
    mode,
    addedBots: [],
    skippedBots: [],
    addedRooms: [],
    skippedRooms: [],
    preservedFields: [],
    restoredFiles: 0,
    secretsRestored: restoredSecretsBuf !== null,
    workspaceId: null,
  }

  try {
    await writeFile(join(stageDir, RESTORE_STAGE_MARK), '')

    // Stage all extracted entries into the temporary sibling directory first.
    for (const [entryPath, data] of files.entries()) {
      if (entryPath === 'manifest.json') continue
      const safePath = normalizeZipPath(entryPath)
      if (safePath === 'bot-home/state.json') continue
      if (safePath === 'bot-home/secrets.json') {
        if (restoredSecretsBuf) {
          const dest = join(stageBotDir, 'secrets.json')
          await mkdir(dirname(dest), { recursive: true })
          await writeFileFlushed(dest, restoredSecretsBuf, { mode: 0o600 })
          report.restoredFiles += 1
        }
        continue
      }
      if (safePath.startsWith('bot-home/')) {
        const rel = safePath.slice('bot-home/'.length)
        if (rel === 'state.lock' || rel === 'secrets.lock') continue
        const dest = join(stageBotDir, rel)
        await mkdir(dirname(dest), { recursive: true })
        await writeFileFlushed(dest, data)
        report.restoredFiles += 1
      } else if (safePath.startsWith('dsh-home/')) {
        const rel = safePath.slice('dsh-home/'.length)
        const dest = join(stageDshDir, rel)
        await mkdir(dirname(dest), { recursive: true })
        await writeFileFlushed(dest, data)
        report.restoredFiles += 1
      }
    }

    // Prepare final state.json inside staging directory.
    const existingStatePath = join(resolvedHome, 'state.json')
    let existingState = null
    if (existsSync(existingStatePath)) {
      try {
        existingState = JSON.parse(await readFile(existingStatePath, 'utf8'))
      } catch {
        existingState = null
      }
    }

    let finalState
    if (mode === 'merge' && existingState !== null) {
      const merged = mergeStates(existingState, incomingState)
      finalState = merged.state
      report.addedBots = merged.report.addedBots
      report.skippedBots = merged.report.skippedBots
      report.addedRooms = merged.report.addedRooms
      report.skippedRooms = merged.report.skippedRooms
      report.preservedFields = merged.report.preservedFields
    } else {
      finalState = structuredClone(incomingState)
      // Preserve local machine's workspaceId if present; otherwise ensureWorkspace() will bind it.
      if (typeof existingState?.workspaceId === 'string' && existingState.workspaceId !== '') {
        finalState.workspaceId = existingState.workspaceId
        report.preservedFields.push('workspaceId')
      } else {
        delete finalState.workspaceId
      }
      report.addedBots = Object.keys(finalState.bots ?? {})
      report.addedRooms = Object.keys(finalState.rooms ?? {})
    }

    await writeFileFlushed(join(stageBotDir, 'state.json'), `${JSON.stringify(finalState, null, 2)}\n`, 'utf8')
    report.restoredFiles += 1

    // Optional test/caller hook before swapping staged data into live directories.
    if (typeof beforeSwapHook === 'function') {
      await beforeSwapHook({ stageDir, stageBotDir, stageDshDir })
    }

    // Commit staged files into target directories.
    let backupOldDir = null
    let hadExistingHome = false
    if (mode === 'replace') {
      // Preserve local/protected bot-home entries not present in the archive (e.g. state.lock,
      // secrets.json when excluded, .env, api-tokens.json, api-endpoint.json, secret-refs,
      // secret-files, workspace, and per-bot browser cookies).
      if (existsSync(resolvedHome)) {
        await preserveLocalFilesForReplace(resolvedHome, stageBotDir)
      }
      backupOldDir = join(parentDir, `.${homeBase}.pre-restore-${stageId}`)
      hadExistingHome = existsSync(resolvedHome)
      if (hadExistingHome) {
        await rename(resolvedHome, backupOldDir)
      }
      try {
        await rename(stageBotDir, resolvedHome)
      } catch (swapError) {
        if (hadExistingHome && existsSync(backupOldDir) && !existsSync(resolvedHome)) {
          await rename(backupOldDir, resolvedHome).catch(() => {})
        }
        throw swapError
      }
    } else {
      // Merge mode: ensure home exists, copy non-existing files, and atomically replace state.json.
      await mkdir(resolvedHome, { recursive: true })
      await copyStagedMerge(stageBotDir, resolvedHome, { overwriteFiles: new Set(['state.json']) })
    }

    // Commit staged dsh-home entries (e.g., sessions/, ui-plugins/).
    // In replace mode, keep backupOldDir until dsh-home commit succeeds so we can roll back bot-home on failure.
    try {
      if (existsSync(stageDshDir)) {
        const dshEntries = await readdir(stageDshDir).catch(() => [])
        if (dshEntries.length > 0) {
          await mkdir(resolvedDshHome, { recursive: true })
          await copyStagedMerge(stageDshDir, resolvedDshHome, { overwriteAll: mode === 'replace' })
        }
      }
    } catch (dshError) {
      if (mode === 'replace' && hadExistingHome && backupOldDir && existsSync(backupOldDir)) {
        const failedSwapDir = join(parentDir, `.${homeBase}.failed-restore-${stageId}`)
        await rename(resolvedHome, failedSwapDir).catch(() => {})
        await rename(backupOldDir, resolvedHome).catch(() => {})
        await rm(failedSwapDir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
      }
      throw dshError
    }

    if (mode === 'replace' && hadExistingHome && backupOldDir) {
      await rm(backupOldDir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
    }
  } finally {
    await rm(stageDir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
  }

  // Reload live host state and automatically re-bind workspaceId via ensureWorkspace().
  if (typeof reloadHost === 'function') {
    await reloadHost()
  }
  if (typeof ensureWorkspace === 'function') {
    const boundWorkspaceId = await ensureWorkspace()
    report.workspaceId = boundWorkspaceId
    if (typeof boundWorkspaceId === 'string' && boundWorkspaceId !== '') {
      const liveStatePath = join(resolvedHome, 'state.json')
      if (existsSync(liveStatePath)) {
        try {
          const liveState = JSON.parse(await readFile(liveStatePath, 'utf8'))
          if (liveState && liveState.workspaceId !== boundWorkspaceId && !liveState.workspaceId) {
            liveState.workspaceId = boundWorkspaceId
            const tmp = `${liveStatePath}.ws-${process.pid}-${Date.now()}.tmp`
            await writeFileFlushed(tmp, `${JSON.stringify(liveState, null, 2)}\n`, 'utf8')
            await replaceFile(tmp, liveStatePath)
          }
        } catch { /* ignore */ }
      }
    }
  }

  return {
    ok: true,
    manifest,
    report,
  }
}

async function preserveLocalFilesForReplace(existingHome, stageBotDir) {
  const preserveNames = new Set(['state.lock', 'secrets.lock', 'secrets.json', '.env'])
  for (const item of STORAGE_MANIFEST) {
    if (item.scope !== 'bot-home' || item.kind === 'prefix') continue
    if (item.name.includes('/')) continue
    if (
      item.moveWithData === false
      || item.rebuildable === true
      || item.privacyTier === 'host'
      || item.privacyTier === 'api'
      || item.privacyTier === 'secret'
    ) {
      preserveNames.add(item.name)
      if (item.sqliteSidecars) {
        for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
          preserveNames.add(`${item.name}${suffix}`)
        }
      }
    }
  }
  // Never preserve state.json over the restored state.json.
  preserveNames.delete('state.json')

  for (const name of preserveNames) {
    const src = join(existingHome, name)
    const dst = join(stageBotDir, name)
    if (!existsSync(src) || existsSync(dst)) continue
    await cp(src, dst, { recursive: true, preserveTimestamps: true }).catch(() => {})
  }

  // Preserve per-bot browser cookies.json if not present in the archive.
  const existingProfiles = join(existingHome, 'browser-profiles')
  if (existsSync(existingProfiles)) {
    const profileEntries = await readdir(existingProfiles, { withFileTypes: true }).catch(() => [])
    for (const dirent of profileEntries) {
      if (!dirent.isDirectory()) continue
      const srcCookies = join(existingProfiles, dirent.name, 'cookies.json')
      const dstCookies = join(stageBotDir, 'browser-profiles', dirent.name, 'cookies.json')
      if (!existsSync(srcCookies) || existsSync(dstCookies)) continue
      await mkdir(dirname(dstCookies), { recursive: true }).catch(() => {})
      await cp(srcCookies, dstCookies, { preserveTimestamps: true }).catch(() => {})
    }
  }
}

async function copyStagedMerge(srcDir, dstDir, { overwriteAll = false, overwriteFiles = new Set() } = {}) {
  const entries = await readdir(srcDir, { withFileTypes: true })
  for (const dirent of entries) {
    const srcPath = join(srcDir, dirent.name)
    const dstPath = join(dstDir, dirent.name)
    if (dirent.isDirectory()) {
      await mkdir(dstPath, { recursive: true })
      await copyStagedMerge(srcPath, dstPath, { overwriteAll, overwriteFiles })
    } else if (dirent.isFile()) {
      const shouldOverwrite = overwriteAll || overwriteFiles.has(dirent.name) || !existsSync(dstPath)
      if (!shouldOverwrite) continue
      const st = await stat(srcPath)
      const tempPath = `${dstPath}.restore-${process.pid}-${Date.now()}.tmp`
      const data = await readFile(srcPath)
      await writeFileFlushed(tempPath, data, { mode: st.mode & 0o777 })
      await replaceFile(tempPath, dstPath)
    }
  }
}
