// The first-run import: a copy of the Bot team in the user's own DSH home. It only reads there.
import { homedir, hostname } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { parseSessionFormatLogFilename } from '@deepseek-ai/dsh-session-format'
import { sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog'
import { parseEntryYaml, stringifyEntryYaml } from '@deepseek-ai/cordis-plugin-include'
import { pidAlive, processStartDefault } from 'ds-bot/process-identity'
import { parse } from 'yaml'
import { copyTree, disk, real, within } from './copy-tree.mjs'

export { within }
export { createWinProcessTimeProbe, processStartDefault, procStatStart, psLstart, WIN_NATIVE_UNAVAILABLE } from 'ds-bot/process-identity'

const { existsSync, readdirSync, readFileSync, statSync } = disk
const { chmod, copyFile, cp, lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, rmdir, stat, symlink, writeFile } = disk.promises
const { COPYFILE_EXCL } = disk.constants

// The rows of a profile patch that hold model settings: DeepSeek's API and account, other
// providers, the default model and the agent presets. Rows of other plugins may name plugins
// that the app does not have.
export const MODEL_ROWS = ['llm-deepseek', 'llm-deepseek-account', 'llm-pi-ai', 'agent-default-model', 'agent-preset-registry']
// The team's lock, its turns in flight and its workspace belong to the old home.
const LEFT_BEHIND = new Set(['state.lock', 'inflight.json', 'workspace'])
const LOCK_STALE_MS = 60_000
// Folders that a project makes again from its own files (windows-onboarding §4): the import card
// offers to leave them out of the work files, and does so by default from 200 MB on.
export const REGENERABLE = new Set(['node_modules', '.venv', '__pycache__', '.pnpm-store', '.next'])
export const REGENERABLE_DEFAULT_BYTES = 200e6

/** The DSH home of the user's own DSH, read as DSH reads DSH_HOME. */
export function userDshHome(env = process.env) {
  const value = env.DSH_HOME?.trim()
  if (!value) return join(homedir(), '.dsh')
  return resolve(value === '~' ? homedir() : /^~[\\/]/u.test(value) ? join(homedir(), value.slice(2)) : value)
}

const readJson = path => JSON.parse(readFileSync(path, 'utf8'))

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/iu

function isSafeSessionSegment(value) {
  if (typeof value !== 'string' || value === '' || value === '.' || value === '..') return false
  if (/[/\\\0:]/u.test(value) || /[. ]$/u.test(value)) return false
  if (process.platform === 'win32' && (/[<>|?*"]/u.test(value) || /\p{Cc}/u.test(value) || WINDOWS_RESERVED_NAME.test(value))) {
    return false
  }
  return true
}

function isSafeSessionId(value) {
  if (typeof value !== 'string' || value === '' || value.includes('\0')) return false
  if (isAbsolute(value) || value.startsWith('/') || value.startsWith('\\')) return false
  const parts = value.split(/[\\/]/u)
  return parts.length > 0 && parts.every(isSafeSessionSegment)
}

function assertSafeSessionPath(sessionsRoot, group, id) {
  if (!isSafeSessionSegment(group) || !isSafeSessionId(id)) {
    throw new Error(`Invalid session path: ${String(group)}/${String(id)}`)
  }
  const resolvedRoot = resolve(sessionsRoot)
  const targetDir = resolve(resolvedRoot, group)
  const target = resolve(targetDir, id)
  if (!within(targetDir, resolvedRoot) || targetDir === resolvedRoot) {
    throw new Error(`Invalid session path: ${group}/${id}`)
  }
  if (!within(target, targetDir) || target === targetDir) {
    throw new Error(`Invalid session path: ${group}/${id}`)
  }
  const realRoot = real(resolvedRoot)
  const realDir = real(targetDir)
  const realTarget = real(target)
  if (!within(realDir, realRoot) || realDir === realRoot) {
    throw new Error(`Invalid session path: ${group}/${id}`)
  }
  if (!within(realTarget, realDir) || realTarget === realDir) {
    throw new Error(`Invalid session path: ${group}/${id}`)
  }
}

/** Every Session the team names: each Bot's chat and tasks' parts, the group conversations and each group's own Session. */
export function sessionIdsOf(team) {
  const ids = segments => segments.map(part => part?.sessionId)
  return [...new Set([
    ...Object.values(team.bots ?? {}).flatMap(bot => [bot.id, bot.sessionId, ...ids(bot.segments ?? []),
      ...(Array.isArray(bot.tasks) ? bot.tasks : []).flatMap(task => [
        task?.sessionId,
        ...ids(Array.isArray(task?.segments) ? task.segments : []),
        ...ids(Array.isArray(task?.inheritedSegments) ? task.inheritedSegments : []),
      ]),
    ]),
    // A group keeps earlier relay parts in `room.parts` (with active relay `room.sessionId`),
    // and per-member earlier parts in `room.segments[botId]`.
    ...Object.values(team.rooms ?? {}).flatMap(room => [
      room.id,
      room.sessionId,
      ...ids(Array.isArray(room.parts) ? room.parts : []),
      ...Object.values(room.sessions ?? {}),
      ...ids(Object.values(room.segments ?? {}).flat()),
    ]),
  ].filter(isSafeSessionId))]
}

/**
 * The team in a DSH home, with the profiles that hold model settings.
 * @returns {{ from: string, team: any, bots: number, rooms: number, profiles: { name: string, rows: any[] }[] } | undefined}
 */
export function findTeam(from) {
  const statePath = join(from, 'bot', 'state.json')
  if (!existsSync(statePath)) return undefined
  const team = readJson(statePath)
  const bots = Object.keys(team.bots ?? {}).length
  if (bots === 0) return undefined
  return { from, team, bots, rooms: Object.keys(team.rooms ?? {}).length, profiles: modelProfiles(from) }
}

function modelProfiles(from) {
  const dir = join(from, 'profiles')
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory()).flatMap((entry) => {
    const file = join(dir, entry.name, 'cordis.patch.yml')
    if (!existsSync(file)) return []
    let patch
    try {
      patch = parseEntryYaml(readFileSync(file, 'utf8'))
    } catch (error) {
      // An unreadable profile has no model settings to copy; the team is still there.
      console.warn(`DS Bot: skipped the model settings in ${file}: ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
    const rows = Array.isArray(patch) ? patch.filter(row => MODEL_ROWS.includes(row?.id)) : []
    return rows.length > 0 ? [{ name: entry.name, rows }] : []
  })
}

/**
 * Whether a running DSH holds the team, by the rule of ds-bot's own lock (src/host/home-lock.js):
 * the holder bumps the lock's mtime, so a stale lock is a holder that is gone. One exception keeps
 * a stalled holder safe: a same-host lock that records the kernel identity of its holder's process
 * (`pidStart`) is still in use when the pid is alive and the identity matches — the heartbeat only
 * stopped because the process cannot run (heavy load, a machine just woken), and the import must
 * not copy a team its owner still writes. An identity that does not match means the pid was reused
 * after the holder died, and the lock is free. And an identity that cannot be read at all — a machine
 * so loaded that ps or PowerShell times out, restricted permissions — is no evidence of death either,
 * so the team counts as in use: a truly dead holder fails the pid check itself, which frees the lock
 * at once. A lock without an identity (written before they existed) keeps the old rule: stale means gone.
 */
export function teamInUse(from, { host = hostname(), now = Date.now(), isAlive = pidAlive, platform = process.platform, processStart = processStartDefault } = {}) {
  const path = join(from, 'bot', 'state.lock')
  const lock = statSync(path, { throwIfNoEntry: false })
  if (lock === undefined) return false
  const fresh = now - lock.mtimeMs < LOCK_STALE_MS
  if (fresh) {
    let holder
    try {
      holder = JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      // Being written right now.
      return true
    }
    if (holder?.released === true) return false
    return holder?.host !== host || isAlive(holder.pid)
  }
  // The heartbeat stopped. On this machine a recorded process identity can still prove the
  // holder is only stalled; without one the old rule applies and no process is asked at all.
  let holder
  try {
    holder = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return false
  }
  if (holder?.released === true) return false
  if (holder?.host !== host || typeof holder.pid !== 'number') return false
  const startOf = (pid) => {
    try {
      const start = processStart === processStartDefault
        ? processStart(platform, pid, { isAlive })
        : processStart(platform, pid)
      if (start === null) return null
      return typeof start === 'string' && start !== '' ? start : undefined
    } catch {
      return undefined
    }
  }
  if (typeof holder.pidStart === 'string' && holder.pidStart !== '') {
    if (!isAlive(holder.pid)) return false
    // null means the kernel confirmed exit (an unreaped zombie, ESRCH on recheck, missing
    // `/proc/<pid>/stat` with matching `/proc/self/stat` inside an Android/proot sandbox,
    // or a foreign elevated service on Windows); a match is the stalled holder, still
    // writing; a mismatch is a reused pid, and the lock is free. An unreadable probe
    // (undefined — including Linux `hidepid`/LSM/non-dumpable hiding a live PID) rechecks
    // isAlive to close exit-during-probe races, then stays conservative while the pid lives.
    const start = startOf(holder.pid)
    if (start === null) return false
    if (start === undefined) return isAlive(holder.pid)
    return start === holder.pidStart
  }
  return false
}

// sessions/<group>/<id>/: the group is the folder the Session works in.
export function sessionDirs(from, ids) {
  const root = join(from, 'sessions')
  const groups = existsSync(root) ? readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name) : []
  const minIndexIds = 32
  const findGroup = process.platform !== 'win32' && ids.length >= minIndexIds && ids.length * groups.length >= 512
    ? sessionFinder(root, groups, ids.length === minIndexIds)
    : id => groups.find(name => existsSync(join(root, name, id)))
  const found = []
  const missing = []
  for (const id of ids) {
    const group = findGroup(id)
    if (group === undefined) missing.push(id)
    else found.push({ id, group })
  }
  return { found, missing }
}

function sessionFinder(root, groups, probeFirst) {
  const indexes = []
  const paths = []
  // At the indexing threshold, a single group's native probes can be cheaper than a listing.
  const first = probeFirst ? join(root, groups[0]) : undefined
  const start = probeFirst ? 1 : 0
  return (id) => {
    if (first !== undefined && existsSync(join(first, id))) return groups[0]
    const key = id !== '' && id !== '.' && id !== '..' && !/[^\x01-\x7f]|[/\\]/u.test(id) ? id.toLowerCase() : undefined
    for (let i = start; i < groups.length; i++) {
      const path = paths[i] ??= join(root, groups[i])
      if (key !== undefined) {
        if (indexes[i] === undefined) indexes[i] = sessionIndex(path)
        if (indexes[i] !== null && !indexes[i].has(key)) continue
      }
      if (existsSync(join(path, id))) return groups[i]
    }
  }
}

function sessionIndex(path) {
  let names
  try {
    names = readdirSync(path)
  } catch {
    return null
  }
  const index = new Set()
  for (const name of names) {
    // Native lookup can fold non-ASCII names differently on each filesystem.
    if (/[^\x00-\x7f]/u.test(name)) return null
    index.add(name.toLowerCase())
  }
  return index
}

// fs.cp that tells `seen` the size of each file it is about to copy.
function cpSeen(source, target, { filter = () => true, seen, ...options }) {
  return cp(source, target, {
    ...options,
    filter: async (path) => {
      if (!await filter(path)) return false
      if (seen !== undefined) {
        const info = await lstat(path).catch(() => undefined)
        if (info?.isFile()) seen(info.size)
      }
      return true
    },
  })
}

async function copySessionDirs(from, to, sessions, signal, seen, each = () => {}) {
  // Keep the original order if two IDs could address the same path or nest inside each other.
  const names = new Set()
  const distinct = sessions.every(({ id }) => {
    const name = id.toLowerCase()
    if (!/^[A-Za-z0-9_-]+$/u.test(id) || names.has(name)) return false
    names.add(name)
    return true
  })
  let next = 0
  let done = 0
  let failure
  const reportBytes = seen === undefined || signal === undefined ? seen : (size) => {
    if (!signal.aborted) seen(size)
  }
  const worker = async () => {
    while (failure === undefined && next < sessions.length) {
      const index = next++
      const { id, group } = sessions[index]
      try {
        signal?.throwIfAborted()
        assertSafeSessionPath(resolve(to, 'sessions'), group, id)
        await cpSeen(join(from, 'sessions', group, id), join(to, 'sessions', group, id), { recursive: true, seen: reportBytes })
        if (signal?.aborted) return
        each(++done, sessions.length)
      } catch (error) {
        if (failure === undefined || index < failure.index) failure = { index, error }
      }
    }
  }
  // The caller can remove the destination as soon as this returns or throws.
  await Promise.all(Array.from({ length: Math.min(distinct ? 4 : 1, sessions.length) }, worker))
  if (failure !== undefined) throw failure.error
  signal?.throwIfAborted()
}

async function moveSessionDirs(stage, to, sessions, signal, rollback, onJournal) {
  const sessionsRoot = resolve(to, 'sessions')
  for (const { id, group } of sessions) {
    signal?.throwIfAborted()
    assertSafeSessionPath(sessionsRoot, group, id)
    const targetDir = join(to, 'sessions', group)
    const target = join(targetDir, id)
    const staged = join(stage, 'sessions', group, id)
    const groupRootCreated = rollback !== undefined ? firstMissingAncestor(targetDir) : undefined
    await mkdir(dirname(target), { recursive: true })
    if (rollback !== undefined) {
      let saved
      let entry
      if (existsSync(target)) {
        saved = join(rollback.sessionsBackupDir, group, id)
        await mkdir(dirname(saved), { recursive: true })
        entry = { target, saved, groupDir: targetDir, groupRootCreated, restoreOnly: true }
        rollback.sessions.push(entry)
        rollback.sessionsBackedUp = true
        try {
          await onJournal?.()
          await rename(target, saved)
        } catch (error) {
          rollback.sessions.pop()
          await onJournal?.().catch((journalError) => { console.error('DS Bot: failed to persist import transaction journal:', journalError) })
          throw error
        }
        delete entry.restoreOnly
      } else {
        entry = { target, saved: undefined, groupDir: targetDir, groupRootCreated }
        rollback.sessions.push(entry)
      }
      try {
        await onJournal?.()
        await rename(staged, target)
      } catch (error) {
        if (saved !== undefined) {
          try {
            await rename(saved, target)
            rollback.sessions.pop()
          } catch {
            // Keep track of the un-restored backup without deleting `target` during rollback.
            entry.restoreOnly = true
            await onJournal?.().catch((journalError) => { console.error('DS Bot: failed to persist import transaction journal:', journalError) })
          }
        } else {
          rollback.sessions.pop()
          if (groupRootCreated !== undefined) {
            await cleanupEmptyAncestors(targetDir, groupRootCreated)
          }
        }
        throw error
      }
    } else {
      // A copy that stopped can have moved the Session in already.
      await rm(target, { recursive: true, force: true })
      await rename(staged, target)
    }
  }
}

/**
 * Copy the team's Sessions into the DSH home `to`, as they lie in `from`; an abort lets active copies finish before rejecting.
 * @param {string} from @param {any} team @param {string} to @param {AbortSignal} [signal]
 * @param {(done: number, total: number) => void} [onProgress] after each Session
 * @returns {Promise<string[]>} their ids
 */
export async function copySessions(from, team, to, signal, onProgress) {
  const { found } = sessionDirs(from, sessionIdsOf(team))
  await copySessionDirs(from, to, found, signal, undefined, onProgress)
  return found.map(({ id }) => id)
}

// Thrown when measuring runs out of time.
const OVER = Symbol('over budget')

// The bytes under `path` into `tally`, links counted as themselves and what cannot be read as
// nothing; `tally.regen` takes the bytes inside the folders that REGENERABLE names.
async function measure(path, clock, tally, regen = false) {
  const pending = [{ path, regen }]
  while (pending.length) {
    const batch = pending.splice(-16)
    // Settle the whole batch before propagating expiry; siblings may still be using the disk.
    const results = await Promise.allSettled(batch.map(async ({ path, regen }) => {
      if (clock.now() > clock.until) throw OVER
      const entry = await lstat(path).catch(() => undefined)
      if (entry === undefined) return
      if (!entry.isDirectory()) {
        tally.bytes += entry.size
        if (regen) tally.regen += entry.size
        return
      }
      if (clock.now() > clock.until) throw OVER
      for (const name of await readdir(path).catch(() => [])) {
        pending.push({ path: join(path, name), regen: regen || REGENERABLE.has(name) })
      }
    }))
    const failed = results.find(result => result.status === 'rejected')
    if (failed) throw failed.reason
    if (clock.now() > clock.until) throw OVER
  }
}

/**
 * What the import card says about the team (windows-onboarding §4): how many of its Sessions are
 * there, the bytes of its chats (the team's own files but its workspace, its Sessions and the
 * attachments), of its work files (the team workspace) and of the regenerable folders among
 * them. The sizes are left out when measuring takes longer than `budget` ms: a team workspace can
 * hold many a node_modules.
 * @returns {Promise<{ sessions: number, chats?: number, work?: number, regen?: number }>}
 */
export async function teamSizes(from, team, { budget = 2000, now = Date.now } = {}) {
  const clock = { until: now() + budget, now }
  const { found } = sessionDirs(from, sessionIdsOf(team))
  if (clock.now() > clock.until) return { sessions: found.length }
  const chats = { bytes: 0, regen: 0 }
  const work = { bytes: 0, regen: 0 }
  try {
    const bot = join(from, 'bot')
    for (const name of await readdir(bot).catch(() => [])) {
      if (!LEFT_BEHIND.has(name)) await measure(join(bot, name), clock, chats)
    }
    for (const { id, group } of found) await measure(join(from, 'sessions', group, id), clock, chats)
    await measure(join(from, 'attachments'), clock, chats)
    await measure(join(bot, 'workspace'), clock, work)
  } catch (error) {
    if (error === OVER) return { sessions: found.length }
    throw error
  }
  return { sessions: found.length, chats: chats.bytes, work: work.bytes, regen: work.regen }
}

const logVersion = name => parseSessionFormatLogFilename(name.replace(/\.(zstd|zst|gz|br)$/u, ''))
const isNewer = (from, { id, group }) => readdirSync(join(from, 'sessions', group, id))
  .some(name => (logVersion(name) ?? 0) > sessionFormatCatalog.currentVersion)

/**
 * Copy into the data location `to` the Sessions its team names that are not there, from the DSH
 * home the team was imported from. Imports before 0.2.3 left out each group's own Session, and
 * such a group does not open (#551). Each Session is put together beside the data and moved in
 * whole; one this DSH cannot read stays where it is. Nothing in the old home changes.
 * @param {string} to @param {AbortSignal} [signal]
 * @returns {Promise<{ copied: string[], newer: string[] }>} the ids copied, and those left for their newer format
 */
export async function restoreSessions(to, signal) {
  const record = join(to, 'bot', 'imported.json')
  const statePath = join(to, 'bot', 'state.json')
  const none = { copied: [], newer: [] }
  if (!existsSync(record) || !existsSync(statePath)) return none
  const { from } = readJson(record)
  if (typeof from !== 'string' || resolve(from) === resolve(to)) return none
  for (const name of readdirSync(to).filter(entry => /^\.restore-\d+$/u.test(entry))) {
    await rm(join(to, name), { recursive: true, force: true })
  }
  const { missing } = sessionDirs(to, sessionIdsOf(readJson(statePath)))
  const { found } = sessionDirs(from, missing)
  const newer = found.filter(session => isNewer(from, session))
  const sessions = found.filter(session => !newer.includes(session))
  if (sessions.length > 0) {
    const stage = join(to, `.restore-${String(Date.now())}`)
    await copySessionDirs(from, stage, sessions, signal)
    await moveSessionDirs(stage, to, sessions, signal)
    await rm(stage, { recursive: true, force: true })
  }
  return { copied: sessions.map(({ id }) => id), newer: newer.map(({ id }) => id) }
}

// The Host's first start on the data location writes a .credentials.yaml of its own: the browser
// session grant of the connection plugin, under client-connection/. A file with nothing else in
// it holds no key of the user's.
async function onlyHostRecords(file) {
  let document
  try {
    document = parse(await readFile(file, 'utf8')) ?? {}
  } catch {
    // A file that does not read as DSH's is the user's to fix, not ours to replace.
    return false
  }
  if (typeof document !== 'object' || Array.isArray(document)) return false
  const { version, refs, records, ...other } = document
  return (version === undefined || version === 1) && Object.keys(other).length === 0
    && Object.keys(refs ?? {}).length === 0
    && Object.keys(records ?? {}).every(key => key.startsWith('client-connection/'))
}

// A key file the data location has already is the user's own, saved there since, and stays;
// a .credentials.yaml that only the Host wrote is not.
// Stages eligible keys into `stage/keys` without modifying `to`.
async function prepareKeys(from, to, stage) {
  const keys = []
  const keptKeys = []
  const planned = []
  for (const name of ['.credentials.yaml', '.env']) {
    const source = join(from, name)
    if (!existsSync(source)) continue
    const target = join(to, name)
    const targetExists = existsSync(target)
    if (targetExists) {
      const canReplace = name === '.credentials.yaml' && await onlyHostRecords(target)
      if (!canReplace) {
        keptKeys.push(name)
        continue
      }
    }
    const staged = join(stage, 'keys', name)
    await mkdir(dirname(staged), { recursive: true })
    await cp(source, staged)
    keys.push(name)
    planned.push({ name, staged, target, replaceExisting: targetExists })
  }
  return { keys, keptKeys, planned }
}

async function commitKeys(stage, planned, rollback, onJournal) {
  const kept = []
  for (const { name, staged, target, replaceExisting } of planned) {
    let saved
    if (rollback !== undefined) {
      let entry
      if (existsSync(target)) {
        if (!replaceExisting || name !== '.credentials.yaml' || !(await onlyHostRecords(target))) {
          kept.push(name)
          continue
        }
        saved = join(rollback.keysBackupDir, name)
        await mkdir(dirname(saved), { recursive: true })
        entry = { target, saved, restoreOnly: true }
        rollback.keys.push(entry)
        rollback.keysBackedUp = true
        try {
          await onJournal?.()
          await rename(target, saved)
        } catch (error) {
          rollback.keys.pop()
          await onJournal?.().catch((journalError) => { console.error('DS Bot: failed to persist import transaction journal:', journalError) })
          throw error
        }
        delete entry.restoreOnly
      } else {
        entry = { target, saved: undefined }
        rollback.keys.push(entry)
      }
      try {
        await onJournal?.()
        await rename(staged, target)
      } catch (error) {
        if (saved !== undefined) {
          try {
            await rename(saved, target)
            rollback.keys.pop()
          } catch {
            // Keep track of the un-restored backup without deleting `target` during rollback.
            entry.restoreOnly = true
            await onJournal?.().catch((journalError) => { console.error('DS Bot: failed to persist import transaction journal:', journalError) })
          }
        } else {
          rollback.keys.pop()
        }
        throw error
      }
    } else {
      if (replaceExisting && existsSync(target) && (name !== '.credentials.yaml' || !(await onlyHostRecords(target)))) {
        kept.push(name)
        continue
      }
      try {
        await cp(staged, target, { force: replaceExisting, errorOnExist: !replaceExisting })
      } catch (error) {
        if (!replaceExisting && error?.code === 'ERR_FS_CP_EEXIST') {
          kept.push(name)
          continue
        }
        throw error
      }
    }
    if (process.platform !== 'win32') await chmod(target, 0o600)
  }
  return kept
}

async function writeStagedBotFile(stage, name, content) {
  const stagedBot = join(stage, 'bot')
  const realStage = real(stage)
  const realStagedBot = real(stagedBot)
  if (!within(realStagedBot, realStage)) {
    throw new Error(`Refusing to write staged bot file outside stage directory: ${realStagedBot}`)
  }
  const dest = join(stagedBot, name)
  try {
    const info = await lstat(dest)
    if (info.isSymbolicLink()) await rm(dest, { force: true })
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  await writeFile(dest, content)
}

async function recordNewlyKeptKeys(summary, stage, newlyKept) {
  if (newlyKept.length === 0) return
  const keptSet = new Set(newlyKept)
  summary.keys = summary.keys.filter(name => !keptSet.has(name))
  for (const name of newlyKept) {
    if (!summary.keptKeys.includes(name)) summary.keptKeys.push(name)
  }
  console.warn(`DS Bot: the import kept the ${newlyKept.join(' and ')} that the data location has`)
  await writeStagedBotFile(stage, 'imported.json', `${JSON.stringify(summary, null, 2)}\n`)
}

async function probeDest(target) {
  try {
    return await lstat(target)
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

async function copyNewEntries(fromDir, toDir, created, signal) {
  signal?.throwIfAborted()
  const existingRoot = await probeDest(toDir)
  if (existingRoot === undefined) {
    try {
      await mkdir(toDir)
      created?.push({ path: toDir, kind: 'dir' })
    } catch (error) {
      if (error?.code === 'EEXIST') {
        const raced = await probeDest(toDir)
        if (raced === undefined || !raced.isDirectory()) return
      } else {
        throw error
      }
    }
  } else if (!existingRoot.isDirectory()) {
    return
  }
  const walk = async (srcDir, dstDir) => {
    signal?.throwIfAborted()
    const names = await readdir(srcDir)
    for (const name of names) {
      signal?.throwIfAborted()
      const src = join(srcDir, name)
      const dst = join(dstDir, name)
      const info = await lstat(src)
      if (info.isDirectory()) {
        const existing = await probeDest(dst)
        if (existing === undefined) {
          try {
            await mkdir(dst)
            created?.push({ path: dst, kind: 'dir' })
          } catch (error) {
            if (error?.code === 'EEXIST') {
              const raced = await probeDest(dst)
              if (raced === undefined || !raced.isDirectory()) continue
            } else {
              throw error
            }
          }
        } else if (!existing.isDirectory()) {
          continue
        }
        await walk(src, dst)
      } else if (info.isSymbolicLink()) {
        const existing = await probeDest(dst)
        if (existing !== undefined) continue
        const linkTarget = await readlink(src)
        try {
          await symlink(linkTarget, dst)
          if (created !== undefined) {
            const written = await lstat(dst).catch(() => undefined)
            created.push({
              path: dst,
              kind: 'symlink',
              ...(written !== undefined ? { dev: written.dev, ino: written.ino } : {}),
            })
          }
        } catch (error) {
          if (error?.code !== 'EEXIST') throw error
        }
      } else if (info.isFile()) {
        const existing = await probeDest(dst)
        if (existing !== undefined) continue
        try {
          await copyFile(src, dst, COPYFILE_EXCL)
          if (created !== undefined) {
            const written = await lstat(dst).catch(() => undefined)
            created.push({
              path: dst,
              kind: 'file',
              ...(written !== undefined ? { dev: written.dev, ino: written.ino } : {}),
            })
          }
        } catch (error) {
          if (error?.code !== 'EEXIST') throw error
        }
      }
    }
  }
  await walk(fromDir, toDir)
}

function firstMissingAncestor(target) {
  let cur = resolve(target)
  if (existsSync(cur)) return undefined
  while (true) {
    const parent = dirname(cur)
    if (parent === cur || existsSync(parent)) return cur
    cur = parent
  }
}

async function cleanupEmptyAncestors(start, stop) {
  let cur = resolve(start)
  const top = resolve(stop)
  while (true) {
    try {
      await rmdir(cur)
    } catch {
      break
    }
    if (cur === top) break
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
}

async function cleanupCreated(entries) {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]
    if (typeof entry === 'string') {
      await rm(entry, { recursive: true, force: true }).catch(() => {})
      continue
    }
    if (entry.kind === 'dir') {
      await rmdir(entry.path).catch(() => {})
      continue
    }
    if (entry.dev !== undefined && entry.ino !== undefined) {
      const info = await lstat(entry.path).catch(() => undefined)
      if (info === undefined || info.dev !== entry.dev || info.ino !== entry.ino) continue
      if (entry.kind === 'symlink' && !info.isSymbolicLink()) continue
      if (entry.kind === 'file' && !info.isFile()) continue
    }
    await rm(entry.path, { force: true }).catch(() => {})
  }
}

async function resolveModelPatchTarget(file, from) {
  let cur = file
  let resolved
  for (let depth = 0; depth < 40; depth += 1) {
    let info
    try {
      info = await lstat(cur)
    } catch (error) {
      if (error?.code === 'ENOENT') {
        resolved = { target: cur, targetExisted: false }
        break
      }
      throw error
    }
    if (!info.isSymbolicLink()) {
      resolved = { target: cur, targetExisted: true, mode: info.mode & 0o777 }
      break
    }
    try {
      const realTarget = await realpath(cur)
      const statInfo = await stat(realTarget)
      resolved = { target: realTarget, targetExisted: true, mode: statInfo.mode & 0o777 }
      break
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      const raw = await readlink(cur)
      cur = resolve(dirname(cur), raw)
    }
  }
  if (resolved === undefined) {
    const error = new Error(`ELOOP: too many symbolic links encountered, open '${file}'`)
    error.code = 'ELOOP'
    throw error
  }
  if (from !== undefined && within(real(resolved.target), real(from))) {
    throw new Error(`Refusing to write model settings into source DSH home: ${real(resolved.target)}`)
  }
  return resolved
}

async function prepareModelRows(to, rows, from) {
  const dir = join(to, 'profiles', 'ds-bot')
  const file = join(dir, 'cordis.patch.yml')
  let isSymlink = false
  let linkTarget
  try {
    const linkInfo = await lstat(file)
    if (linkInfo.isSymbolicLink()) {
      isSymlink = true
      linkTarget = await readlink(file)
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  const { target, targetExisted } = await resolveModelPatchTarget(file, from)
  const previousContent = targetExisted ? await readFile(target, 'utf8') : undefined
  const targetDirRootCreated = targetExisted ? undefined : firstMissingAncestor(dirname(target))
  const current = previousContent !== undefined ? parseEntryYaml(previousContent) : undefined
  const ids = new Set(rows.map(row => row.id))
  const kept = Array.isArray(current) ? current.filter(row => !ids.has(row?.id)) : []
  return {
    dir,
    file,
    from,
    target,
    isSymlink,
    linkTarget,
    targetDirRootCreated,
    content: stringifyEntryYaml([...kept, ...rows]),
    existed: targetExisted,
    previousContent,
  }
}

async function writeModelPatch({ dir, file, from, content }) {
  const { target, mode } = await resolveModelPatchTarget(file, from)
  const targetDir = target === file ? dir : dirname(target)
  await mkdir(targetDir, { recursive: true })
  const temp = join(targetDir, `.cordis.patch.yml.import-${String(Date.now())}-${String(process.pid)}`)
  try {
    await writeFile(temp, content)
    if (mode !== undefined && process.platform !== 'win32') await chmod(temp, mode)
    await rename(temp, target)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

async function restoreModelPatch({ dir, file, from, target = file, isSymlink = false, linkTarget, targetDirRootCreated, existed, previousContent }) {
  if (!existed) {
    await rm(target, { force: true })
    if (targetDirRootCreated !== undefined) {
      await cleanupEmptyAncestors(dirname(target), targetDirRootCreated)
    }
    if (isSymlink && linkTarget !== undefined) {
      try {
        await lstat(file)
      } catch (error) {
        if (error?.code === 'ENOENT') await symlink(linkTarget, file)
        else throw error
      }
    }
    return
  }
  await writeModelPatch({ dir, file, from, content: previousContent })
}

async function writeImportJournal(journalPath, payload) {
  const temp = `${journalPath}.tmp-${String(process.pid)}`
  try {
    await writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`)
    await rename(temp, journalPath)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

function uniqueBackupPath(to, prefix = 'bot-backup', stamp = new Date().toISOString().replace(/[:.]/gu, '-')) {
  const taken = candidate => existsSync(candidate) || existsSync(`${candidate}-sessions`) || existsSync(`${candidate}-keys`)
  const base = join(to, `${prefix}-${stamp}`)
  if (!taken(base)) return base
  for (let i = 1; ; i += 1) {
    const candidate = `${base}-${String(i)}`
    if (!taken(candidate)) return candidate
  }
}

/**
 * Copy the team of `from` into the data location `to`, which the Host has started on once,
 * so that DSH does not take the copied Sessions' folders for its own projects. The old team's
 * workspace files go into `workspace`, without replacing a file that is there, and the key
 * files only where the data location has none of the user's own. `leaveRegenerable` leaves the
 * REGENERABLE folders out of the workspace files, `skipWork` all of them; `onProgress` hears the
 * bytes copied so far as each file is about to be copied. When `replace` is true, an existing
 * `bot` directory in `to` is archived to a `bot-backup-*` folder before moving the staged import
 * into place, and restored if the final swap fails.
 * Everything but the keys, the model settings and the workspace files is put together in a
 * folder beside the data and moved in at the end. A copy that stops or fails removes that
 * folder; one that was killed leaves it behind, and the next copy removes it.
 * @param {{ from: string, to: string, workspace: string, profile?: string, dsh?: string, currentVersion?: string, signal?: AbortSignal,
 *   leaveRegenerable?: boolean, skipWork?: boolean, replace?: boolean, onProgress?: (bytes: number) => void }} options
 */
export async function importTeam({ from, to, workspace, profile, dsh, currentVersion, signal, leaveRegenerable = false, skipWork = false, replace = false, onProgress }) {
  const found = findTeam(from)
  if (found === undefined) throw new Error(`There is no Bot team in ${from}`)
  if (within(real(workspace), real(join(to, 'bot')))) {
    throw new Error(`Workspace ${workspace} cannot be inside ${join(to, 'bot')}`)
  }
  if (!replace) {
    const present = existsSync(join(to, 'bot', 'state.json')) ? readJson(join(to, 'bot', 'state.json')) : undefined
    if (Object.keys(present?.bots ?? {}).length > 0) throw new Error(`${to} already has a Bot team`)
  }
  for (const name of (existsSync(to) ? readdirSync(to) : []).filter(entry => /^\.import-\d+$/u.test(entry))) {
    await rm(join(to, name), { recursive: true, force: true })
  }
  const stage = join(to, `.import-${String(Date.now())}`)
  try {
    let bytes = 0
    const seen = (size) => { bytes += size; onProgress?.(bytes) }
    return await copyThroughStage({ found, from, to, workspace, profile, dsh, currentVersion, signal, stage, leaveRegenerable, skipWork, replace, seen })
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 5 }).catch((error) => { console.error(error) })
  }
}

const LEGACY_PORTABLE_BROWSER_ACTIVE = new Set(['refs', 'script', 'task', 'bot-browser', 'readonly'])

// DSH npm bundles live in the old DSH home's profile and are not copied into the desktop app's
// isolated profile. Drop bundle-specific slot selections, caches and provenance so an imported
// team does not wake up broken on a bundle that is not installed here, while preserving built-in
// choices (including an explicit `builtin:readonly` opt-out), MCP plugins, custom entries and
// registry sources.
function stripProfilePlugins(team) {
  const plugins = team?.plugins && typeof team.plugins === 'object' && !Array.isArray(team.plugins)
    ? team.plugins
    : null
  const custom = plugins?.custom && typeof plugins.custom === 'object' && !Array.isArray(plugins.custom) ? plugins.custom : {}
  const snapshots = plugins?.snapshots && typeof plugins.snapshots === 'object' && !Array.isArray(plugins.snapshots) ? plugins.snapshots : {}
  const mcpSnapshotIds = new Set(
    Object.entries(snapshots).filter(([, snap]) => snap?.kind === 'mcp').map(([id]) => id),
  )
  const isPortableMcpId = (id) => {
    if (typeof id !== 'string') return false
    const trimmed = id.trim()
    if (!trimmed) return false
    const customKind = Object.hasOwn(custom, trimmed) ? custom[trimmed]?.kind : undefined
    if (customKind === 'dsh') return false
    return trimmed.startsWith('mcp:') || customKind === 'mcp' || mcpSnapshotIds.has(trimmed)
  }
  const isPortableSlotTarget = (id) => {
    if (typeof id !== 'string') return false
    const trimmed = id.trim()
    return trimmed.startsWith('builtin:') || isPortableMcpId(trimmed)
  }

  let strippedBrowserSlot = false
  if (plugins) {
    if (plugins.slots && typeof plugins.slots === 'object' && !Array.isArray(plugins.slots)) {
      for (const [slot, target] of Object.entries(plugins.slots)) {
        if (isPortableSlotTarget(target)) continue
        const trimmed = typeof target === 'string' ? target.trim() : ''
        if (slot === 'browser' && LEGACY_PORTABLE_BROWSER_ACTIVE.has(trimmed)) {
          plugins.slots[slot] = trimmed === 'readonly' ? 'builtin:readonly' : 'builtin:bot-browser'
        } else {
          if (slot === 'browser' && trimmed !== '') strippedBrowserSlot = true
          delete plugins.slots[slot]
        }
      }
    }
    if (Object.hasOwn(plugins, 'slotPackages')) plugins.slotPackages = {}
    if (plugins.snapshots && typeof plugins.snapshots === 'object' && !Array.isArray(plugins.snapshots)) {
      for (const [id, snap] of Object.entries(plugins.snapshots)) {
        if (snap?.kind !== 'mcp') delete plugins.snapshots[id]
      }
    }
    if (plugins.enabled && typeof plugins.enabled === 'object' && !Array.isArray(plugins.enabled)) {
      for (const id of Object.keys(plugins.enabled)) {
        if (!isPortableMcpId(id)) delete plugins.enabled[id]
      }
    }
    if (plugins.consent && typeof plugins.consent === 'object' && !Array.isArray(plugins.consent)) {
      for (const id of Object.keys(plugins.consent)) {
        if (!isPortableMcpId(id)) delete plugins.consent[id]
      }
    }
    for (const key of ['managedBundles', 'trustedOfficialBundles', 'customRegistries', 'knownPrefixes', 'knownTools', 'bundleTools']) {
      if (Object.hasOwn(plugins, key)) plugins[key] = {}
    }
  }

  // `ds-bot/src/host/store.js` backfills an absent `plugins.slots.browser` from legacy
  // `state.browser.active` without deleting `state.browser`. Clear legacy `browser.active`
  // whenever we stripped a non-portable `plugins.slots.browser` (so neither an uninstalled
  // bundle nor an abandoned `readonly` can resurrect) or whenever `browser.active` itself
  // names a non-portable bundle.
  if (team?.browser && typeof team.browser === 'object' && !Array.isArray(team.browser) && typeof team.browser.active === 'string') {
    const legacyActive = team.browser.active.trim()
    if (strippedBrowserSlot || (legacyActive !== '' && !LEGACY_PORTABLE_BROWSER_ACTIVE.has(legacyActive) && !isPortableSlotTarget(legacyActive))) {
      delete team.browser.active
    }
  }
}

async function copyThroughStage({ found, from, to, workspace, profile, dsh, currentVersion, signal, stage, leaveRegenerable, skipWork, replace, seen }) {
  const oldBot = join(from, 'bot')
  const realOldBot = real(oldBot)
  signal?.throwIfAborted()
  await cpSeen(realOldBot, join(stage, 'bot'), { recursive: true, seen, filter: path => !LEFT_BEHIND.has(relative(realOldBot, path).split(/[\\/]/u)[0]) })
  const team = readJson(join(stage, 'bot', 'state.json'))
  // The new data location registers its own team workspace. A DSH Agent's Sessions do not move
  // to a fresh part, so they would go on working in the old team folder in the user's DSH home.
  delete team.workspaceId
  team.agents = {}
  stripProfilePlugins(team)
  // First-time import into the desktop app is not an in-place upgrade; seed the current app
  // version on the staged copy so the first launch does not pop an unexpected "What's new" dialog.
  if (typeof currentVersion === 'string' && currentVersion.trim() !== '') {
    team.lastSeenVersion = currentVersion.trim()
  }
  await writeStagedBotFile(stage, 'state.json', JSON.stringify(team, null, 2))
  const { found: sessions, missing } = sessionDirs(from, sessionIdsOf(found.team))
  signal?.throwIfAborted()
  await copySessionDirs(from, stage, sessions, signal, seen)
  signal?.throwIfAborted()
  if (existsSync(join(from, 'attachments'))) await cpSeen(join(from, 'attachments'), join(stage, 'attachments'), { recursive: true, seen })

  signal?.throwIfAborted()
  const { keys, keptKeys, planned: plannedKeys } = await prepareKeys(from, to, stage)
  if (keptKeys.length > 0) console.warn(`DS Bot: the import kept the ${keptKeys.join(' and ')} that the data location has`)
  const rows = found.profiles.find(entry => entry.name === profile)?.rows ?? []

  const targetBot = join(to, 'bot')
  const backupStamp = new Date().toISOString().replace(/[:.]/gu, '-')
  const backupCandidate = replace ? uniqueBackupPath(to, 'bot-backup', backupStamp) : undefined
  const backupPath = replace && existsSync(targetBot) ? backupCandidate : undefined
  const backupBase = backupCandidate !== undefined ? basename(backupCandidate) : undefined
  const sessionsBackupDir = backupBase !== undefined ? join(to, `${backupBase}-sessions`) : undefined
  const keysBackupDir = backupBase !== undefined ? join(to, `${backupBase}-keys`) : undefined
  const journalPath = backupBase !== undefined ? join(to, `.import-journal-${backupBase}.json`) : undefined
  const willBackupSessions = replace && sessions.some(({ id, group }) => existsSync(join(to, 'sessions', group, id)))
  const summary = {
    from, at: new Date().toISOString(), ...(dsh ? { dsh } : {}),
    bots: found.bots, rooms: found.rooms, sessions: sessions.length, missingSessions: missing,
    keys, keptKeys, modelSettings: rows.length > 0 ? profile : null,
    ...(skipWork ? { workFiles: 'skipped' } : leaveRegenerable ? { workFiles: 'regenerable left out' } : {}),
    ...(backupPath ? { backup: backupPath } : {}),
    ...(willBackupSessions ? { backupSessions: sessionsBackupDir } : {}),
  }
  signal?.throwIfAborted()
  await writeStagedBotFile(stage, 'imported.json', `${JSON.stringify(summary, null, 2)}\n`)

  if (!replace) {
    signal?.throwIfAborted()
    await mkdir(workspace, { recursive: true })
    if (!skipWork && existsSync(join(oldBot, 'workspace'))) {
      const leave = leaveRegenerable ? path => path.split(/[\\/]/u).some(name => REGENERABLE.has(name)) : undefined
      // Bots that ran npm or pnpm there leave links, some of them to nothing.
      const skipped = await copyTree(join(oldBot, 'workspace'), workspace, { force: false, skip: true, signal, leave, seen })
      if (skipped.length > 0) console.warn('DS Bot: the import skipped what it could not read in the old team workspace:', skipped)
    }
    signal?.throwIfAborted()
    const newlyKept = await commitKeys(stage, plannedKeys)
    await recordNewlyKeptKeys(summary, stage, newlyKept)
    const modelPatch = rows.length > 0 ? await prepareModelRows(to, rows, from) : undefined
    let modelPatchWritten = false
    if (modelPatch !== undefined) {
      await writeModelPatch(modelPatch)
      modelPatchWritten = true
    }
    try {
      await moveSessionDirs(stage, to, sessions, signal)
      signal?.throwIfAborted()
      if (existsSync(join(stage, 'attachments'))) await cp(join(stage, 'attachments'), join(to, 'attachments'), { recursive: true, force: false })
      signal?.throwIfAborted()
      // Until this rename the data has no new Bot team, so a copy that stopped can run again.
      await rm(targetBot, { recursive: true, force: true })
      await rename(join(stage, 'bot'), targetBot)
    } catch (error) {
      if (modelPatchWritten) {
        try {
          await restoreModelPatch(modelPatch)
        } catch (restoreError) {
          console.error(restoreError)
          const message = error instanceof Error ? error.message : String(error)
          const restoreMessage = restoreError instanceof Error ? restoreError.message : String(restoreError)
          const combined = new Error(`${message} (failed to restore model settings at ${modelPatch.target}: ${restoreMessage})`, { cause: error })
          if (typeof error?.code === 'string') combined.code = error.code
          combined.rollbackFailed = true
          combined.restoreErrors = [`failed to restore model settings at ${modelPatch.target}: ${restoreMessage}`]
          throw combined
        }
      }
      throw error
    }
    return summary
  }

  // Transactional replace mode: track every live mutation so abort or failure in any step
  // restores the prior bot/, sessions/, keys, attachments, workspace, and cordis.patch.yml.
  // Displaced same-ID sessions and keys live outside `stage` so a successful import preserves
  // replaced chats beside `bot-backup-*` and a failed rollback never deletes un-restored data.
  const rollback = {
    workspaceRootCreated: firstMissingAncestor(workspace),
    workspaceCreated: [],
    keys: [],
    sessions: [],
    attachmentsCreated: [],
    botBackupPending: false,
    botBackedUp: false,
    botSwapped: false,
    modelPatchWritten: false,
    sessionsBackupDir,
    sessionsBackedUp: false,
    keysBackupDir,
    keysBackedUp: false,
  }
  const startedAt = new Date().toISOString()
  let journalCreated = false
  const persistJournal = async (status = 'in-progress', extra = {}) => {
    if (journalPath === undefined) return
    await writeImportJournal(journalPath, {
      from,
      to,
      startedAt,
      updatedAt: new Date().toISOString(),
      status,
      ...(backupPath !== undefined && (rollback.botBackedUp || rollback.botBackupPending) ? { backupPath } : {}),
      botBackedUp: rollback.botBackedUp,
      botSwapped: rollback.botSwapped,
      ...(rollback.sessionsBackedUp ? { sessionsBackupDir: rollback.sessionsBackupDir } : {}),
      sessions: rollback.sessions.map(({ target, saved, restoreOnly }) => ({ target, saved, ...(restoreOnly ? { restoreOnly } : {}) })),
      ...(rollback.keysBackedUp ? { keysBackupDir: rollback.keysBackupDir } : {}),
      keys: rollback.keys.map(({ target, saved, restoreOnly }) => ({ target, saved, ...(restoreOnly ? { restoreOnly } : {}) })),
      ...extra,
    })
    journalCreated = true
  }
  let modelPatch
  try {
    signal?.throwIfAborted()
    await mkdir(workspace, { recursive: true })
    if (!skipWork && existsSync(join(oldBot, 'workspace'))) {
      const leave = leaveRegenerable ? path => path.split(/[\\/]/u).some(name => REGENERABLE.has(name)) : undefined
      // Bots that ran npm or pnpm there leave links, some of them to nothing.
      const skipped = await copyTree(join(oldBot, 'workspace'), workspace, { force: false, skip: true, signal, leave, seen, created: rollback.workspaceCreated })
      if (skipped.length > 0) console.warn('DS Bot: the import skipped what it could not read in the old team workspace:', skipped)
    }
    signal?.throwIfAborted()
    if (backupPath !== undefined) {
      rollback.botBackupPending = true
      await persistJournal('in-progress')
      await rename(targetBot, backupPath)
      rollback.botBackedUp = true
      rollback.botBackupPending = false
      await persistJournal('in-progress')
    } else {
      await persistJournal('in-progress')
    }
    const newlyKept = await commitKeys(stage, plannedKeys, rollback, () => persistJournal('in-progress'))
    await recordNewlyKeptKeys(summary, stage, newlyKept)
    await moveSessionDirs(stage, to, sessions, signal, rollback, () => persistJournal('in-progress'))
    signal?.throwIfAborted()
    if (existsSync(join(stage, 'attachments'))) {
      await copyNewEntries(join(stage, 'attachments'), join(to, 'attachments'), rollback.attachmentsCreated, signal)
    }
    signal?.throwIfAborted()
    if (backupPath === undefined) await rm(targetBot, { recursive: true, force: true })
    rollback.botSwapped = true
    await persistJournal('in-progress')
    await rename(join(stage, 'bot'), targetBot)
    signal?.throwIfAborted()
    modelPatch = rows.length > 0 ? await prepareModelRows(to, rows, from) : undefined
    if (modelPatch !== undefined) {
      await writeModelPatch(modelPatch)
      rollback.modelPatchWritten = true
      signal?.throwIfAborted()
    }
  } catch (error) {
    rollback.botBackupPending = false
    const restoreErrors = []
    if (rollback.modelPatchWritten && modelPatch !== undefined) {
      try {
        await restoreModelPatch(modelPatch)
      } catch (restoreError) {
        const restoreMessage = restoreError instanceof Error ? restoreError.message : String(restoreError)
        restoreErrors.push(`failed to restore model settings at ${modelPatch.target}: ${restoreMessage}`)
        console.error(restoreError)
      }
    }
    let botRestoreFailed = false
    if (rollback.botSwapped) {
      try {
        if (existsSync(targetBot)) {
          if (rollback.botBackedUp) await rename(targetBot, join(stage, 'bot'))
          else await rm(targetBot, { recursive: true, force: true })
        }
        rollback.botSwapped = false
      } catch (restoreError) {
        botRestoreFailed = true
        const restoreMessage = restoreError instanceof Error ? restoreError.message : String(restoreError)
        restoreErrors.push(`failed to revert swapped bot folder at ${targetBot}: ${restoreMessage}`)
        console.error(restoreError)
      }
    }
    if (rollback.botBackedUp && backupPath !== undefined && !botRestoreFailed) {
      try {
        await rename(backupPath, targetBot)
        rollback.botBackedUp = false
      } catch (restoreError) {
        botRestoreFailed = true
        const restoreMessage = restoreError instanceof Error ? restoreError.message : String(restoreError)
        restoreErrors.push(`failed to restore backup from ${backupPath}: ${restoreMessage}`)
        console.error(restoreError)
      }
    }
    await cleanupCreated(rollback.attachmentsCreated)
    let sessionsRestoreFailed = false
    const remainingSessions = []
    for (let i = rollback.sessions.length - 1; i >= 0; i -= 1) {
      const entry = rollback.sessions[i]
      const { target, saved, groupDir, groupRootCreated, restoreOnly } = entry
      let rmFailed = false
      if (!restoreOnly) {
        try {
          await rm(target, { recursive: true, force: true })
        } catch (restoreError) {
          rmFailed = true
          sessionsRestoreFailed = true
          const restoreMessage = restoreError instanceof Error ? restoreError.message : String(restoreError)
          restoreErrors.push(`failed to remove interrupted session at ${target}: ${restoreMessage}`)
          console.error(restoreError)
        }
      }
      if (saved !== undefined) {
        if (rmFailed) {
          remainingSessions.unshift(entry)
        } else {
          try {
            await rename(saved, target)
          } catch (restoreError) {
            sessionsRestoreFailed = true
            const restoreMessage = restoreError instanceof Error ? restoreError.message : String(restoreError)
            restoreErrors.push(`failed to restore session backup from ${saved}: ${restoreMessage}`)
            console.error(restoreError)
            remainingSessions.unshift({ ...entry, restoreOnly: true })
          }
        }
      } else if (rmFailed) {
        remainingSessions.unshift(entry)
      } else if (groupRootCreated !== undefined) {
        await cleanupEmptyAncestors(groupDir, groupRootCreated)
      }
    }
    rollback.sessions = remainingSessions
    if (rollback.sessionsBackedUp && !sessionsRestoreFailed) {
      await rm(rollback.sessionsBackupDir, { recursive: true, force: true }).catch(() => {})
      rollback.sessionsBackedUp = false
    }
    let keysRestoreFailed = false
    const remainingKeys = []
    for (let i = rollback.keys.length - 1; i >= 0; i -= 1) {
      const entry = rollback.keys[i]
      const { target, saved, restoreOnly } = entry
      let rmFailed = false
      if (!restoreOnly) {
        try {
          await rm(target, { force: true })
        } catch (restoreError) {
          rmFailed = true
          keysRestoreFailed = true
          const restoreMessage = restoreError instanceof Error ? restoreError.message : String(restoreError)
          restoreErrors.push(`failed to remove interrupted key at ${target}: ${restoreMessage}`)
          console.error(restoreError)
        }
      }
      if (saved !== undefined) {
        if (rmFailed) {
          remainingKeys.unshift(entry)
        } else {
          try {
            await rename(saved, target)
          } catch (restoreError) {
            keysRestoreFailed = true
            const restoreMessage = restoreError instanceof Error ? restoreError.message : String(restoreError)
            restoreErrors.push(`failed to restore key backup from ${saved}: ${restoreMessage}`)
            console.error(restoreError)
            remainingKeys.unshift({ ...entry, restoreOnly: true })
          }
        }
      } else if (rmFailed) {
        remainingKeys.unshift(entry)
      }
    }
    rollback.keys = remainingKeys
    if (rollback.keysBackedUp && !keysRestoreFailed) {
      await rm(rollback.keysBackupDir, { recursive: true, force: true }).catch(() => {})
      rollback.keysBackedUp = false
    }
    await cleanupCreated(rollback.workspaceCreated)
    if (rollback.workspaceRootCreated !== undefined) {
      await cleanupEmptyAncestors(workspace, rollback.workspaceRootCreated)
    }
    if (restoreErrors.length > 0) {
      const backupPaths = [
        ...(botRestoreFailed && rollback.botBackedUp && backupPath !== undefined ? [backupPath] : []),
        ...(sessionsRestoreFailed && rollback.sessionsBackedUp ? [rollback.sessionsBackupDir] : []),
        ...(keysRestoreFailed && rollback.keysBackedUp ? [rollback.keysBackupDir] : []),
      ]
      try {
        await persistJournal('rollback-failed', { restoreErrors, backupPaths })
      } catch (journalError) {
        const journalMessage = journalError instanceof Error ? journalError.message : String(journalError)
        restoreErrors.push(`failed to persist import journal at ${journalPath}: ${journalMessage}`)
        console.error('DS Bot: failed to persist import transaction journal:', journalError)
      }
      const message = error instanceof Error ? error.message : String(error)
      const combined = new Error(`${message} (${restoreErrors.join('; ')})`, { cause: error })
      if (typeof error?.code === 'string') combined.code = error.code
      combined.rollbackFailed = true
      combined.restoreErrors = restoreErrors
      combined.backupPaths = backupPaths
      if (journalCreated && journalPath !== undefined) combined.journalPath = journalPath
      throw combined
    }
    if (journalCreated && journalPath !== undefined) {
      await rm(journalPath, { force: true }).catch(() => {})
    }
    throw error
  }
  if (rollback.keysBackedUp) {
    await rm(rollback.keysBackupDir, { recursive: true, force: true }).catch(() => {})
  }
  if (journalCreated && journalPath !== undefined) {
    await rm(journalPath, { force: true }).catch(() => {})
  }
  return summary
}

const JOURNAL_NAME_RE = /^\.import-journal-.+\.json$/u

function isPathInsideDir(candidate, dir) {
  if (typeof candidate !== 'string' || candidate === '') return false
  const realDir = real(dir)
  const realCandidate = real(candidate)
  return within(realCandidate, realDir) && realCandidate !== realDir
}

function hasUntrackedFiles(dir, accountedPaths) {
  const stack = [dir]
  while (stack.length > 0) {
    const current = stack.pop()
    if (accountedPaths.has(real(current))) continue
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      return true
    }
    for (const entry of entries) {
      const child = join(current, entry.name)
      if (accountedPaths.has(real(child))) continue
      if (entry.isDirectory()) stack.push(child)
      else return true
    }
  }
  return false
}

/**
 * Recovers any unfinished or rollback-failed replace-import transaction journals in `dataDir`
 * before the Host starts or `restoreSessions` runs.
 * Restores backed-up `bot/`, `sessions/`, and key files, deleting the journal on clean recovery.
 * Throws a `rollbackFailed` error with `backupPaths` and `journalPath` if recovery fails.
 * @param {string} dataDir
 * @returns {Promise<{ recovered: number }>}
 */
export async function recoverImportJournals(dataDir) {
  if (typeof dataDir !== 'string' || dataDir === '' || !existsSync(dataDir)) return { recovered: 0 }
  const names = readdirSync(dataDir).filter(entry => JOURNAL_NAME_RE.test(entry)).sort().reverse()
  if (names.length === 0) return { recovered: 0 }
  let recovered = 0
  const targetBot = join(dataDir, 'bot')
  for (const name of names) {
    const journalPath = join(dataDir, name)
    let journal
    try {
      journal = readJson(journalPath)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const err = new Error(`Could not read interrupted import journal ${journalPath}: ${message}`, { cause: error })
      err.rollbackFailed = true
      err.restoreErrors = [`failed to read import journal ${journalPath}: ${message}`]
      err.backupPaths = []
      err.journalPath = journalPath
      throw err
    }
    const restoreErrors = []
    const backupPath = typeof journal?.backupPath === 'string' && isPathInsideDir(journal.backupPath, dataDir)
      ? journal.backupPath
      : undefined
    const sessionsBackupDir = typeof journal?.sessionsBackupDir === 'string' && isPathInsideDir(journal.sessionsBackupDir, dataDir)
      ? journal.sessionsBackupDir
      : undefined
    const keysBackupDir = typeof journal?.keysBackupDir === 'string' && isPathInsideDir(journal.keysBackupDir, dataDir)
      ? journal.keysBackupDir
      : undefined
    let botSwapped = journal?.botSwapped === true
    let botBackedUp = journal?.botBackedUp === true
    let botRestoreFailed = false
    const hasBotBackup = backupPath !== undefined && existsSync(backupPath)
    if (botBackedUp && !hasBotBackup) {
      // Never delete targetBot when its backup is missing: targetBot may already be the restored original.
      botRestoreFailed = true
      restoreErrors.push(`bot backup is missing at ${String(journal?.backupPath ?? 'unknown')}`)
    } else if (!botBackedUp && !botSwapped && hasBotBackup) {
      // Process crashed after rename(targetBot, backupPath) and before botBackedUp was persisted.
      if (!existsSync(targetBot)) {
        try {
          await rename(backupPath, targetBot)
        } catch (restoreError) {
          botRestoreFailed = true
          const restoreMessage = restoreError instanceof Error ? restoreError.message : String(restoreError)
          restoreErrors.push(`failed to restore backup from ${backupPath}: ${restoreMessage}`)
          console.error(restoreError)
        }
      } else {
        botRestoreFailed = true
        restoreErrors.push(`cannot restore bot backup from ${backupPath}: destination ${targetBot} already exists`)
      }
    } else if (botSwapped || (botBackedUp && hasBotBackup)) {
      if (existsSync(targetBot)) {
        try {
          await rm(targetBot, { recursive: true, force: true })
          botSwapped = false
        } catch (restoreError) {
          botRestoreFailed = true
          const restoreMessage = restoreError instanceof Error ? restoreError.message : String(restoreError)
          restoreErrors.push(`failed to revert swapped bot folder at ${targetBot}: ${restoreMessage}`)
          console.error(restoreError)
        }
      } else {
        botSwapped = false
      }
      if (botBackedUp && hasBotBackup && !botRestoreFailed) {
        try {
          await rename(backupPath, targetBot)
          botBackedUp = false
        } catch (restoreError) {
          botRestoreFailed = true
          const restoreMessage = restoreError instanceof Error ? restoreError.message : String(restoreError)
          restoreErrors.push(`failed to restore backup from ${backupPath}: ${restoreMessage}`)
          console.error(restoreError)
        }
      }
    }
    let sessionsRestoreFailed = false
    const remainingSessions = []
    const accountedSessionBackups = new Set()
    const sessionEntries = Array.isArray(journal?.sessions) ? journal.sessions : []
    for (let i = sessionEntries.length - 1; i >= 0; i -= 1) {
      const entry = sessionEntries[i]
      if (!entry || !isPathInsideDir(entry.target, dataDir)) continue
      const hasDeclaredSaved = typeof entry.saved === 'string' && entry.saved !== ''
      const saved = hasDeclaredSaved && isPathInsideDir(entry.saved, dataDir) ? entry.saved : undefined
      if (saved !== undefined) accountedSessionBackups.add(real(saved))
      if (entry.restoreOnly) {
        if (saved !== undefined && existsSync(saved) && !existsSync(entry.target)) {
          try {
            await mkdir(dirname(entry.target), { recursive: true })
            await rename(saved, entry.target)
          } catch (restoreError) {
            sessionsRestoreFailed = true
            const restoreMessage = restoreError instanceof Error ? restoreError.message : String(restoreError)
            restoreErrors.push(`failed to restore session backup from ${saved}: ${restoreMessage}`)
            console.error(restoreError)
            remainingSessions.unshift(entry)
          }
        }
      } else if (hasDeclaredSaved && (saved === undefined || !existsSync(saved))) {
        // Never delete entry.target when the declared backup is missing: it may already be restored.
        sessionsRestoreFailed = true
        restoreErrors.push(`session backup is missing at ${entry.saved}`)
        remainingSessions.unshift(entry)
      } else {
        let rmFailed = false
        if (existsSync(entry.target)) {
          try {
            await rm(entry.target, { recursive: true, force: true })
          } catch (restoreError) {
            rmFailed = true
            sessionsRestoreFailed = true
            const restoreMessage = restoreError instanceof Error ? restoreError.message : String(restoreError)
            restoreErrors.push(`failed to remove interrupted session at ${entry.target}: ${restoreMessage}`)
            console.error(restoreError)
          }
        }
        if (saved !== undefined) {
          if (rmFailed) {
            remainingSessions.unshift(entry)
          } else {
            try {
              await mkdir(dirname(entry.target), { recursive: true })
              await rename(saved, entry.target)
            } catch (restoreError) {
              sessionsRestoreFailed = true
              const restoreMessage = restoreError instanceof Error ? restoreError.message : String(restoreError)
              restoreErrors.push(`failed to restore session backup from ${saved}: ${restoreMessage}`)
              console.error(restoreError)
              remainingSessions.unshift({ ...entry, restoreOnly: true })
            }
          }
        } else if (rmFailed) {
          remainingSessions.unshift(entry)
        }
      }
    }
    if (sessionsBackupDir !== undefined && !sessionsRestoreFailed && existsSync(sessionsBackupDir)) {
      if (hasUntrackedFiles(sessionsBackupDir, accountedSessionBackups)) {
        sessionsRestoreFailed = true
        restoreErrors.push(`untracked session backups remain in ${sessionsBackupDir}`)
      } else {
        await rm(sessionsBackupDir, { recursive: true, force: true }).catch(() => {})
      }
    }
    let keysRestoreFailed = false
    const remainingKeys = []
    const accountedKeyBackups = new Set()
    const keyEntries = Array.isArray(journal?.keys) ? journal.keys : []
    for (let i = keyEntries.length - 1; i >= 0; i -= 1) {
      const entry = keyEntries[i]
      if (!entry || !isPathInsideDir(entry.target, dataDir)) continue
      const hasDeclaredSaved = typeof entry.saved === 'string' && entry.saved !== ''
      const saved = hasDeclaredSaved && isPathInsideDir(entry.saved, dataDir) ? entry.saved : undefined
      if (saved !== undefined) accountedKeyBackups.add(real(saved))
      if (entry.restoreOnly) {
        if (saved !== undefined && existsSync(saved) && !existsSync(entry.target)) {
          try {
            await mkdir(dirname(entry.target), { recursive: true })
            await rename(saved, entry.target)
          } catch (restoreError) {
            keysRestoreFailed = true
            const restoreMessage = restoreError instanceof Error ? restoreError.message : String(restoreError)
            restoreErrors.push(`failed to restore key backup from ${saved}: ${restoreMessage}`)
            console.error(restoreError)
            remainingKeys.unshift(entry)
          }
        }
      } else if (hasDeclaredSaved && (saved === undefined || !existsSync(saved))) {
        // Never delete entry.target when the declared backup is missing: it may already be restored.
        keysRestoreFailed = true
        restoreErrors.push(`key backup is missing at ${entry.saved}`)
        remainingKeys.unshift(entry)
      } else {
        let rmFailed = false
        if (existsSync(entry.target)) {
          try {
            await rm(entry.target, { force: true })
          } catch (restoreError) {
            rmFailed = true
            keysRestoreFailed = true
            const restoreMessage = restoreError instanceof Error ? restoreError.message : String(restoreError)
            restoreErrors.push(`failed to remove interrupted key at ${entry.target}: ${restoreMessage}`)
            console.error(restoreError)
          }
        }
        if (saved !== undefined) {
          if (rmFailed) {
            remainingKeys.unshift(entry)
          } else {
            try {
              await mkdir(dirname(entry.target), { recursive: true })
              await rename(saved, entry.target)
            } catch (restoreError) {
              keysRestoreFailed = true
              const restoreMessage = restoreError instanceof Error ? restoreError.message : String(restoreError)
              restoreErrors.push(`failed to restore key backup from ${saved}: ${restoreMessage}`)
              console.error(restoreError)
              remainingKeys.unshift({ ...entry, restoreOnly: true })
            }
          }
        } else if (rmFailed) {
          remainingKeys.unshift(entry)
        }
      }
    }
    if (keysBackupDir !== undefined && !keysRestoreFailed && existsSync(keysBackupDir)) {
      if (hasUntrackedFiles(keysBackupDir, accountedKeyBackups)) {
        keysRestoreFailed = true
        restoreErrors.push(`untracked key backups remain in ${keysBackupDir}`)
      } else {
        await rm(keysBackupDir, { recursive: true, force: true }).catch(() => {})
      }
    }
    if (restoreErrors.length > 0) {
      const backupPaths = [
        ...(botRestoreFailed && backupPath !== undefined && existsSync(backupPath) ? [backupPath] : []),
        ...(sessionsRestoreFailed && sessionsBackupDir !== undefined && existsSync(sessionsBackupDir) ? [sessionsBackupDir] : []),
        ...(keysRestoreFailed && keysBackupDir !== undefined && existsSync(keysBackupDir) ? [keysBackupDir] : []),
      ]
      const updatedJournal = {
        ...journal,
        updatedAt: new Date().toISOString(),
        status: 'rollback-failed',
        botBackedUp,
        botSwapped,
        sessions: remainingSessions,
        keys: remainingKeys,
        restoreErrors,
        backupPaths,
      }
      if (!botBackedUp && !botRestoreFailed) delete updatedJournal.backupPath
      if (!sessionsRestoreFailed && (sessionsBackupDir === undefined || !existsSync(sessionsBackupDir))) {
        delete updatedJournal.sessionsBackupDir
      }
      if (!keysRestoreFailed && (keysBackupDir === undefined || !existsSync(keysBackupDir))) {
        delete updatedJournal.keysBackupDir
      }
      try {
        await writeImportJournal(journalPath, updatedJournal)
      } catch (journalError) {
        const journalMessage = journalError instanceof Error ? journalError.message : String(journalError)
        restoreErrors.push(`failed to update import journal at ${journalPath}: ${journalMessage}`)
        console.error('DS Bot: failed to update import transaction journal:', journalError)
      }
      const err = new Error(`Could not recover interrupted import (${restoreErrors.join('; ')})`)
      err.rollbackFailed = true
      err.restoreErrors = restoreErrors
      err.backupPaths = backupPaths
      err.journalPath = journalPath
      throw err
    }
    await rm(journalPath, { force: true })
    recovered += 1
  }
  return { recovered }
}
