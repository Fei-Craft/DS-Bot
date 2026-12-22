import { randomUUID } from 'node:crypto'
import { constants, createWriteStream } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { parse } from 'yaml'
import { within } from './folders.js'

export const MAX_DEPTH = 8
export const MAX_FILES = 500
export const MAX_FILE_BYTES = 5 * 1024 * 1024
export const MAX_TOTAL_BYTES = 25 * 1024 * 1024
export const STALE_IMPORT_MS = 60 * 60 * 1000
export const IGNORED_ENTRIES = Object.freeze(new Set([
  '.git',
  'node_modules',
  '.DS_Store',
  '__pycache__',
  '.venv',
  'dist',
  'build',
]))

export const SECRET_FILE = /^\.env(?:\..+)?$|^\.(?:npmrc|pypirc|netrc)$/iu
const PUBLIC_ENV_FILE = Object.freeze(new Set(['.env.example', '.env.sample', '.env.template']))
export const isSecretFile = name => SECRET_FILE.test(name) && !PUBLIC_ENV_FILE.has(name.toLowerCase())

const BUNDLE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u
const SEALED_FILE_MODE = 0o400
const SEALED_DIRECTORY_MODE = 0o500
const WRITABLE_FILE_MODE = 0o600
const WRITABLE_DIRECTORY_MODE = 0o700
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)

export function withinPath(inner, outer, platform = process.platform) {
  if (platform === process.platform) return within(inner, outer)
  const separator = platform === 'win32' ? '\\' : '/'
  const fold = p => (platform === 'win32' ? String(p).toLowerCase() : String(p))
  const a = fold(inner)
  const b = fold(outer)
  return a === b || a.startsWith(b.endsWith(separator) ? b : b + separator)
}

async function fileAt(path) {
  if (!(await lstat(path)).isFile()) throw new Error('Skill bundles must contain ordinary files and folders.')
  const file = await open(path, READ_FLAGS)
  try {
    const info = await file.stat()
    if (!info.isFile()) throw new Error('Skill bundles must contain ordinary files and folders.')
    if (info.nlink > 1) throw new Error('Skill bundles cannot contain hard links.')
    if (info.size > MAX_FILE_BYTES) throw new Error('Each file in a skill bundle must be 5 MB or smaller.')
    return { file, stat: info }
  } catch (error) {
    await file.close()
    throw error
  }
}

function flag(data, key) {
  const value = data[key]
  if (value === undefined) return undefined
  if (typeof value === 'boolean') return value
  if (value === 1 || (typeof value === 'string' && /^(?:1|true|yes|on)$/iu.test(value))) return true
  if (value === 0 || (typeof value === 'string' && /^(?:0|false|no|off)$/iu.test(value))) return false
  throw new Error(`The ${key} field in SKILL.md must be a boolean.`)
}

async function readSkill(directory, validateName) {
  const path = join(directory, 'SKILL.md')
  const { file } = await fileAt(path).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new Error('The selected skill folder must contain SKILL.md.')
    throw error
  })
  let raw
  try {
    raw = await file.readFile({ encoding: 'utf8' })
  } finally {
    await file.close()
  }
  const head = /^\uFEFF?---\r?\n([\s\S]*?)^---(?:\r?\n|$)/mu.exec(raw)
  if (!head || head.index !== 0) throw new Error('SKILL.md must begin with YAML frontmatter.')
  let data
  try {
    data = parse(head[1])
  } catch {
    throw new Error('SKILL.md contains invalid YAML frontmatter.')
  }
  if (typeof data?.name !== 'string' || typeof data.description !== 'string' || !data.description.trim()) {
    throw new Error('SKILL.md must have a name and description.')
  }
  for (const key of ['disableModelInvocation', 'modelInvocable', 'userInvocable']) {
    if (Object.hasOwn(data, key)) throw new Error(`Use disable-model-invocation or user-invocable instead of ${key} in SKILL.md.`)
  }
  const invocation = {
    modelInvocable: flag(data, 'disable-model-invocation') !== true,
    userInvocable: flag(data, 'user-invocable') !== false,
  }
  const metadata = data.metadata && typeof data.metadata === 'object' && !Array.isArray(data.metadata) ? data.metadata : undefined
  if (metadata !== undefined) {
    try {
      JSON.stringify(metadata)
    } catch {
      throw new Error('SKILL.md metadata must not contain circular references.')
    }
  }
  return {
    name: validateName(data.name),
    description: data.description.trim().slice(0, 2000),
    content: raw.slice(head[0].length).trim(),
    invocation,
    ...(typeof data.whenToUse === 'string' && data.whenToUse.trim() ? { whenToUse: data.whenToUse.trim() } : {}),
    ...(metadata === undefined ? {} : { metadata }),
    path: path.split(sep).join('/'),
    resourceBase: { kind: 'directory', path: directory.split(sep).join('/') },
  }
}

async function copySkillFiles(source, destination, counters, depth = 0) {
  if (!(await lstat(source)).isDirectory() || relative(source, await realpath(source)) !== '') {
    throw new Error('Skill bundles cannot contain symbolic links.')
  }
  if (depth > MAX_DEPTH) throw new Error(`Skill bundles cannot exceed a folder depth of ${MAX_DEPTH}.`)
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (IGNORED_ENTRIES.has(entry.name)) continue
    if (entry.isFile() && isSecretFile(entry.name)) {
      throw new Error(`Skill bundles cannot contain secret files such as ${entry.name}. Remove it from the folder and try again.`)
    }
    if (entry.isSymbolicLink()) throw new Error('Skill bundles cannot contain symbolic links.')
    const from = join(source, entry.name)
    const to = join(destination, entry.name)
    if (entry.isDirectory()) {
      if (depth + 1 > MAX_DEPTH) throw new Error(`Skill bundles cannot exceed a folder depth of ${MAX_DEPTH}.`)
      await mkdir(to)
      await copySkillFiles(from, to, counters, depth + 1)
    } else if (entry.isFile()) {
      counters.files += 1
      if (counters.files > MAX_FILES) throw new Error(`Skill bundles cannot contain more than ${MAX_FILES} files.`)
      const { file, stat: info } = await fileAt(from)
      if (counters.bytes + info.size > MAX_TOTAL_BYTES) {
        await file.close()
        throw new Error('Skill bundles cannot exceed 25 MB in total.')
      }
      let fileBytes = 0
      const meter = new Transform({
        transform(chunk, _encoding, callback) {
          fileBytes += chunk.length
          if (fileBytes > MAX_FILE_BYTES) {
            callback(new Error('Each file in a skill bundle must be 5 MB or smaller.'))
            return
          }
          if (counters.bytes + fileBytes > MAX_TOTAL_BYTES) {
            callback(new Error('Skill bundles cannot exceed 25 MB in total.'))
            return
          }
          callback(null, chunk)
        },
      })
      try {
        await pipeline(
          file.createReadStream({ autoClose: false }),
          meter,
          createWriteStream(to, { flags: 'wx', mode: 0o600 | (info.mode & 0o111) }),
        )
        counters.bytes += fileBytes
      } finally {
        await file.close()
      }
    } else {
      throw new Error('Skill bundles cannot contain symbolic links or special files.')
    }
  }
}

async function sealTree(path) {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const full = join(path, entry.name)
    if (entry.isDirectory()) {
      await sealTree(full)
      continue
    }
    const info = await lstat(full)
    await chmod(full, SEALED_FILE_MODE | (info.mode & 0o100))
  }
  await chmod(path, SEALED_DIRECTORY_MODE)
}

// Undo the seal before deleting a bundle tree: a sealed directory has no write bit, so a
// plain recursive remove fails (EACCES, or EPERM on Windows).
export async function makeRemovable(path) {
  const info = await lstat(path).catch(() => undefined)
  if (!info) return
  if (!info.isDirectory()) {
    await chmod(path, WRITABLE_FILE_MODE).catch(() => {})
    return
  }
  await chmod(path, WRITABLE_DIRECTORY_MODE).catch(() => {})
  for (const entry of await readdir(path, { withFileTypes: true }).catch(() => [])) {
    await makeRemovable(join(path, entry.name))
  }
}

async function removeTree(path) {
  await makeRemovable(path).catch(() => {})
  await rm(path, { recursive: true, force: true })
}

async function sourceFolder(rt, directory) {
  if (typeof directory !== 'string' || !isAbsolute(directory)) throw new Error('Choose a skill folder or enter its full path.')
  const path = await realpath(directory).catch(() => undefined)
  if (!path || !(await stat(path).catch(() => undefined))?.isDirectory()) {
    throw new Error('The selected skill folder does not exist.')
  }
  const home = await realpath(rt.home)
  const dataRoots = await Promise.all([rt.dshHome, process.env.DS_BOT_USER_DSH_HOME].filter(Boolean).map(rt.realBeyond))
  const isSkillFolder = dataRoots.some(root => {
    const skills = join(root, 'skills')
    return within(path, skills) && !within(skills, path)
  })
  if (within(home, path) || within(path, join(home, 'capability-skills'))
    || dataRoots.some(root => within(root, path)) || (!isSkillFolder && await rt.inData(path))) {
    throw new Error('Choose a skill folder outside DeepSeek Harness data or inside its skills folder.')
  }
  if (await rt.privateClash(path)) throw new Error('Choose a skill folder outside private Bot folders.')
  return path
}

async function bundleRoot(rt, create = false) {
  const root = join(await realpath(rt.home), 'capability-skills')
  if (create) await mkdir(root, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
  if (!(await lstat(root)).isDirectory()) throw new Error('The managed skill library is not a directory.')
  return root
}

export async function previewDirectorySkill(rt, input, validateName) {
  const directory = await sourceFolder(rt, input)
  const { name, description } = await readSkill(directory, validateName)
  return { name, description, directory }
}

export async function stageDirectorySkill(rt, input, expectedName, validateName) {
  const directory = await sourceFolder(rt, input)
  const selected = await readSkill(directory, validateName)
  if (expectedName !== undefined && selected.name !== expectedName) {
    throw new Error('The skill name in SKILL.md does not match this capability.')
  }
  const root = await bundleRoot(rt, true)
  const stagingPath = await mkdtemp(join(root, '.import-'))
  try {
    await copySkillFiles(directory, stagingPath, { files: 0, bytes: 0 })
    const { name, description } = await readSkill(stagingPath, validateName)
    if (expectedName !== undefined && name !== expectedName) {
      throw new Error('The skill name in SKILL.md does not match this capability.')
    }
    await sealTree(stagingPath)
    const bundleId = randomUUID()
    const finalPath = join(root, bundleId)
    return { directory, bundleId, stagingPath, finalPath, name, description }
  } catch (error) {
    await removeTree(stagingPath).catch(() => {})
    throw error
  }
}

export async function commitStagedDirectorySkill(staged) {
  await rename(staged.stagingPath, staged.finalPath)
}

export async function abortStagedDirectorySkill(staged) {
  if (!staged) return
  if (staged.stagingPath) await removeTree(staged.stagingPath).catch(() => {})
  if (staged.finalPath) await removeTree(staged.finalPath).catch(() => {})
}

async function managedDirectory(rt, id) {
  if (typeof id !== 'string' || !BUNDLE_ID.test(id)) throw new Error('Invalid managed skill directory.')
  return join(await bundleRoot(rt), id)
}

export async function loadDirectorySkill(rt, item, validateName) {
  const directory = await managedDirectory(rt, item.bundleId)
  if (!(await lstat(directory)).isDirectory()) throw new Error('The managed skill directory is missing or invalid.')
  const skill = await readSkill(directory, validateName)
  if (skill.name !== item.name) throw new Error('The skill name in SKILL.md does not match this capability.')
  return { ...skill, description: item.description }
}

export async function discardDirectorySkill(rt, id) {
  const directory = await managedDirectory(rt, id)
  await removeTree(directory)
}

export async function isManagedSkillResource(rt, id, targetPath, { platform } = {}) {
  try {
    if (typeof targetPath !== 'string' || targetPath === '') return false
    const directory = await managedDirectory(rt, id)
    if (!(await lstat(directory)).isDirectory()) return false
    const realDir = await realpath(directory)
    const resolved = await rt.realBeyond(resolve(targetPath))
    return withinPath(resolved, realDir, platform)
  } catch {
    return false
  }
}

export async function sweepSkillBundles(rt, referencedIds, { staleImportMs = STALE_IMPORT_MS, now = Date.now() } = {}) {
  const root = await bundleRoot(rt, false).catch(() => undefined)
  if (!root) return
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const full = join(root, entry.name)
    if (entry.name.startsWith('.import-')) {
      const info = await lstat(full).catch(() => undefined)
      if (info && now - info.mtimeMs >= staleImportMs) {
        await removeTree(full).catch(() => {})
      }
      continue
    }
    // Resolve references per candidate: an import that commits during this sweep must keep its bundle.
    const referenced = typeof referencedIds === 'function' ? referencedIds() : referencedIds
    if (BUNDLE_ID.test(entry.name) && !referenced?.has?.(entry.name)) {
      await removeTree(full).catch(() => {})
    }
  }
}
