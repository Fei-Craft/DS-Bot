import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { test } from 'node:test'
import { validateCapabilityName } from '../src/host/capabilities.js'
import {
  IGNORED_ENTRIES,
  MAX_DEPTH,
  MAX_FILE_BYTES,
  MAX_FILES,
  MAX_TOTAL_BYTES,
  abortStagedDirectorySkill,
  commitStagedDirectorySkill,
  discardDirectorySkill,
  isManagedSkillResource,
  loadDirectorySkill,
  makeRemovable,
  previewDirectorySkill,
  stageDirectorySkill,
  sweepSkillBundles,
  withinPath,
} from '../src/host/capability-skill-directories.js'

const realBeyond = async (targetPath) => {
  const rest = []
  for (let at = targetPath; ; at = dirname(at)) {
    const found = await realpath(at).catch(() => undefined)
    if (found !== undefined) return join(found, ...rest)
    if (dirname(at) === at) return targetPath
    rest.unshift(basename(at))
  }
}

function makeEnv(t, { inData = () => false, privateClash = () => false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsb-skill-dirs-'))
  // Committed bundles are sealed read-only, so the tear-down unseals before removing.
  t.after(async () => {
    await makeRemovable(join(root, 'bot-home', 'capability-skills')).catch(() => {})
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  const home = join(root, 'bot-home')
  const dshHome = join(root, 'dsh-home')
  mkdirSync(home, { recursive: true })
  mkdirSync(dshHome, { recursive: true })
  const rt = {
    home,
    dshHome,
    realBeyond,
    inData: async path => inData(path),
    privateClash: async path => privateClash(path),
  }
  return { root, home, dshHome, rt }
}

const listStaged = home => (existsSync(join(home, 'capability-skills'))
  ? readdirSync(join(home, 'capability-skills')).filter(name => name.startsWith('.import-'))
  : [])

test('imports a valid skill folder with references/scripts and preserves executable mode', async t => {
  const { root, home, rt } = makeEnv(t)
  const src = join(root, 'my-skill')
  mkdirSync(join(src, 'references'), { recursive: true })
  mkdirSync(join(src, 'scripts'), { recursive: true })
  writeFileSync(join(src, 'SKILL.md'), `---
name: sample-skill
description: Read reference docs.
disable-model-invocation: true
user-invocable: false
metadata:
  owner: docs
---
Use references/guide.txt carefully.
`)
  writeFileSync(join(src, 'references', 'guide.txt'), 'Guide body')
  const scriptPath = join(src, 'scripts', 'check.sh')
  writeFileSync(scriptPath, '#!/bin/sh\necho ok\n')
  chmodSync(scriptPath, 0o755)

  const preview = await previewDirectorySkill(rt, src, validateCapabilityName)
  assert.deepEqual(preview, {
    name: 'sample-skill',
    description: 'Read reference docs.',
    directory: realpathSync(src),
  })

  const staged = await stageDirectorySkill(rt, src, 'sample-skill', validateCapabilityName)
  assert.equal(existsSync(staged.stagingPath), true)
  await commitStagedDirectorySkill(staged)
  assert.equal(existsSync(staged.stagingPath), false)
  assert.equal(existsSync(staged.finalPath), true)
  assert.deepEqual(listStaged(home), [])

  const loaded = await loadDirectorySkill(rt, { name: 'sample-skill', description: 'Read reference docs.', bundleId: staged.bundleId }, validateCapabilityName)
  assert.equal(loaded.name, 'sample-skill')
  assert.equal(loaded.description, 'Read reference docs.')
  assert.equal(loaded.content, 'Use references/guide.txt carefully.')
  assert.deepEqual(loaded.invocation, { modelInvocable: false, userInvocable: false })
  assert.deepEqual(loaded.metadata, { owner: 'docs' })
  assert.equal(loaded.resourceBase.kind, 'directory')
  if (process.platform !== 'win32') {
    assert.equal((statSync(join(staged.finalPath, 'scripts', 'check.sh')).mode & 0o100) !== 0, true)
  }

  await discardDirectorySkill(rt, staged.bundleId)
  assert.equal(existsSync(staged.finalPath), false)
})

test('aborts cleanly and rejects interior symlinks, hardlinks, and circular YAML', async t => {
  const { root, home, rt } = makeEnv(t)
  const src = join(root, 'bad-skill')
  mkdirSync(join(src, 'references'), { recursive: true })
  writeFileSync(join(src, 'SKILL.md'), '---\nname: bad-skill\ndescription: Test.\n---\nBody.\n')

  const stagedAbort = await stageDirectorySkill(rt, src, 'bad-skill', validateCapabilityName)
  await abortStagedDirectorySkill(stagedAbort)
  assert.deepEqual(listStaged(home), [])

  const outside = join(root, 'outside.txt')
  writeFileSync(outside, 'secret')
  const sym = join(src, 'references', 'sym.txt')
  symlinkSync(outside, sym)
  await assert.rejects(stageDirectorySkill(rt, src, 'bad-skill', validateCapabilityName), /symbolic link/i)
  assert.deepEqual(listStaged(home), [])
  rmSync(sym)

  const hard = join(src, 'references', 'hard.txt')
  linkSync(outside, hard)
  await assert.rejects(stageDirectorySkill(rt, src, 'bad-skill', validateCapabilityName), /hard link/i)
  assert.deepEqual(listStaged(home), [])
  rmSync(hard)

  writeFileSync(join(src, 'SKILL.md'), '---\nname: bad-skill\nmetadata: &loop\n  self: *loop\ndescription: Test.\n---\nBody.\n')
  await assert.rejects(stageDirectorySkill(rt, src, 'bad-skill', validateCapabilityName), /circular references/i)
  assert.deepEqual(listStaged(home), [])
})

test('enforces depth, file-count, single-file, and total byte caps and skips ignored directories', async t => {
  const { root, home, rt } = makeEnv(t)

  // Ignored directories do not block or get copied.
  const ignoredSrc = join(root, 'ignored-skill')
  mkdirSync(join(ignoredSrc, '.git'), { recursive: true })
  mkdirSync(join(ignoredSrc, 'node_modules', 'pkg'), { recursive: true })
  writeFileSync(join(ignoredSrc, 'SKILL.md'), '---\nname: ignored-skill\ndescription: Skips ignored dirs.\n---\nOk.\n')
  writeFileSync(join(ignoredSrc, '.DS_Store'), 'junk')
  symlinkSync('/nonexistent', join(ignoredSrc, '.git', 'dangling'))
  writeFileSync(join(ignoredSrc, 'node_modules', 'pkg', 'big.txt'), 'ignored')
  const okStaged = await stageDirectorySkill(rt, ignoredSrc, 'ignored-skill', validateCapabilityName)
  await commitStagedDirectorySkill(okStaged)
  for (const name of IGNORED_ENTRIES) assert.equal(existsSync(join(okStaged.finalPath, name)), false, `${name} must be skipped`)
  await discardDirectorySkill(rt, okStaged.bundleId)

  // Depth 9 (> MAX_DEPTH = 8) fails.
  const deepSrc = join(root, 'deep-skill')
  mkdirSync(deepSrc, { recursive: true })
  writeFileSync(join(deepSrc, 'SKILL.md'), '---\nname: deep-skill\ndescription: Deep.\n---\nBody.\n')
  let nested = deepSrc
  for (let i = 1; i <= MAX_DEPTH + 1; i += 1) nested = join(nested, `d${i}`)
  mkdirSync(nested, { recursive: true })
  writeFileSync(join(nested, 'leaf.txt'), 'too deep')
  await assert.rejects(stageDirectorySkill(rt, deepSrc, 'deep-skill', validateCapabilityName), /depth/i)
  assert.deepEqual(listStaged(home), [])

  // File count > MAX_FILES (500) fails.
  const manySrc = join(root, 'many-skill')
  mkdirSync(join(manySrc, 'items'), { recursive: true })
  writeFileSync(join(manySrc, 'SKILL.md'), '---\nname: many-skill\ndescription: Many.\n---\nBody.\n')
  for (let i = 0; i < MAX_FILES; i += 1) writeFileSync(join(manySrc, 'items', `f${i}.txt`), 'x')
  await assert.rejects(stageDirectorySkill(rt, manySrc, 'many-skill', validateCapabilityName), /500 files/i)
  assert.deepEqual(listStaged(home), [])

  // Single file > MAX_FILE_BYTES (5 MB) fails.
  const bigFileSrc = join(root, 'big-file-skill')
  mkdirSync(bigFileSrc, { recursive: true })
  writeFileSync(join(bigFileSrc, 'SKILL.md'), '---\nname: big-file-skill\ndescription: Big file.\n---\nBody.\n')
  const bigFile = join(bigFileSrc, 'blob.bin')
  writeFileSync(bigFile, '')
  truncateSync(bigFile, MAX_FILE_BYTES + 1)
  await assert.rejects(stageDirectorySkill(rt, bigFileSrc, 'big-file-skill', validateCapabilityName), /5 MB/i)
  assert.deepEqual(listStaged(home), [])

  // Total bytes > MAX_TOTAL_BYTES (25 MB) fails even when each file <= 5 MB.
  const bigTotalSrc = join(root, 'big-total-skill')
  mkdirSync(bigTotalSrc, { recursive: true })
  writeFileSync(join(bigTotalSrc, 'SKILL.md'), '---\nname: big-total-skill\ndescription: Big total.\n---\nBody.\n')
  for (let i = 0; i < 6; i += 1) {
    const chunk = join(bigTotalSrc, `part-${i}.bin`)
    writeFileSync(chunk, '')
    truncateSync(chunk, 4.5 * 1024 * 1024)
  }
  assert.ok(6 * 4.5 * 1024 * 1024 > MAX_TOTAL_BYTES)
  await assert.rejects(stageDirectorySkill(rt, bigTotalSrc, 'big-total-skill', validateCapabilityName), /25 MB/i)
  assert.deepEqual(listStaged(home), [])
})

test('resolves a symlinked root folder once and checks realpath against data and privacy bounds', async t => {
  const { root, home, dshHome, rt } = makeEnv(t, {
    privateClash: path => path.includes('private-zone'),
  })
  const realSkill = join(root, 'store', 'linked-skill')
  mkdirSync(realSkill, { recursive: true })
  writeFileSync(join(realSkill, 'SKILL.md'), '---\nname: linked-skill\ndescription: Symlink root.\n---\nBody.\n')

  const rootLink = join(root, 'symlinked-root')
  symlinkSync(realSkill, rootLink)
  const preview = await previewDirectorySkill(rt, rootLink, validateCapabilityName)
  assert.equal(preview.directory, realpathSync(realSkill))

  // A root symlink pointing into a private zone must still be blocked.
  const privSkill = join(root, 'private-zone', 'secret-skill')
  mkdirSync(privSkill, { recursive: true })
  writeFileSync(join(privSkill, 'SKILL.md'), '---\nname: secret-skill\ndescription: Secret.\n---\nBody.\n')
  const privLink = join(root, 'safe-looking-link')
  symlinkSync(privSkill, privLink)
  await assert.rejects(previewDirectorySkill(rt, privLink, validateCapabilityName), /private Bot/i)

  // DSH skills subdir remains allowed; DSH root itself is blocked.
  const dshSkill = join(dshHome, 'skills', 'global-skill')
  mkdirSync(dshSkill, { recursive: true })
  writeFileSync(join(dshSkill, 'SKILL.md'), '---\nname: global-skill\ndescription: In dsh skills.\n---\nBody.\n')
  const dshPreview = await previewDirectorySkill(rt, dshSkill, validateCapabilityName)
  assert.equal(dshPreview.name, 'global-skill')
  await assert.rejects(previewDirectorySkill(rt, dshHome, validateCapabilityName), /DeepSeek Harness data/i)
  mkdirSync(join(home, 'capability-skills'), { recursive: true })
  await assert.rejects(previewDirectorySkill(rt, join(home, 'capability-skills'), validateCapabilityName), /DeepSeek Harness data/i)
})

test('isManagedSkillResource preserves ENOENT inside bundles, blocks escapes, and handles win32 casing', async t => {
  const { root, rt } = makeEnv(t)
  const src = join(root, 'res-skill')
  mkdirSync(join(src, 'references'), { recursive: true })
  writeFileSync(join(src, 'SKILL.md'), '---\nname: res-skill\ndescription: Resource test.\n---\nBody.\n')
  writeFileSync(join(src, 'references', 'present.md'), 'ok')
  const staged = await stageDirectorySkill(rt, src, 'res-skill', validateCapabilityName)
  await commitStagedDirectorySkill(staged)

  assert.equal(await isManagedSkillResource(rt, staged.bundleId, join(staged.finalPath, 'references', 'present.md')), true)
  assert.equal(await isManagedSkillResource(rt, staged.bundleId, join(staged.finalPath, 'references', 'missing.md')), true)
  assert.equal(await isManagedSkillResource(rt, staged.bundleId, join(staged.finalPath, '..', 'other', 'x.md')), false)
  assert.equal(await isManagedSkillResource(rt, 'not-a-uuid', join(staged.finalPath, 'references', 'present.md')), false)

  // Windows drive letter and segment casing check.
  assert.equal(withinPath('c:\\Users\\Alice\\.dsh\\capability-skills\\abc\\references\\missing.md', 'C:\\Users\\alice\\.dsh\\capability-skills\\ABC', 'win32'), true)
  assert.equal(withinPath('c:\\Users\\Alice\\.dsh\\capability-skills\\other\\x.md', 'C:\\Users\\alice\\.dsh\\capability-skills\\ABC', 'win32'), false)
})

test('sweepSkillBundles removes stale .import-* dirs and unreferenced bundles while keeping live ones', async t => {
  const { home, rt } = makeEnv(t)
  const capRoot = join(home, 'capability-skills')
  mkdirSync(capRoot, { recursive: true })
  const staleImport = join(capRoot, '.import-stale')
  const freshImport = join(capRoot, '.import-fresh')
  const orphanUuid = '11111111-1111-4111-8111-111111111111'
  const liveUuid = '22222222-2222-4222-8222-222222222222'
  mkdirSync(staleImport)
  mkdirSync(freshImport)
  mkdirSync(join(capRoot, orphanUuid))
  mkdirSync(join(capRoot, liveUuid))
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000)
  utimesSync(staleImport, twoHoursAgo, twoHoursAgo)

  await sweepSkillBundles(rt, new Set([liveUuid]))
  assert.equal(existsSync(staleImport), false)
  assert.equal(existsSync(join(capRoot, orphanUuid)), false)
  assert.equal(existsSync(freshImport), true)
  assert.equal(existsSync(join(capRoot, liveUuid)), true)
})

test('a committed bundle is sealed read-only so a skill script cannot rewrite its own snapshot', async t => {
  const { root, home, rt } = makeEnv(t)
  const src = join(root, 'sealed-skill')
  mkdirSync(join(src, 'references'), { recursive: true })
  mkdirSync(join(src, 'scripts'), { recursive: true })
  writeFileSync(join(src, 'SKILL.md'), '---\nname: sealed-skill\ndescription: Sealed.\n---\nBody.\n')
  writeFileSync(join(src, 'references', 'guide.txt'), 'Guide body')
  writeFileSync(join(src, 'scripts', 'check.sh'), '#!/bin/sh\necho ok\n')
  chmodSync(join(src, 'scripts', 'check.sh'), 0o755)

  const staged = await stageDirectorySkill(rt, src, 'sealed-skill', validateCapabilityName)
  await commitStagedDirectorySkill(staged)

  if (process.platform !== 'win32') {
    for (const rel of ['SKILL.md', join('references', 'guide.txt'), join('scripts', 'check.sh')]) {
      assert.equal(statSync(join(staged.finalPath, rel)).mode & 0o222, 0, `${rel} must not be writable`)
    }
    // Clearing the write bits in a directory also stops creating and deleting entries in it.
    for (const rel of ['', 'references', 'scripts']) {
      assert.equal(statSync(join(staged.finalPath, rel)).mode & 0o222, 0, `${rel || '.'} must not be writable`)
    }
    assert.equal(statSync(join(staged.finalPath, 'scripts', 'check.sh')).mode & 0o100, 0o100, 'a script keeps the execute bit')
    // Root ignores mode bits, so only a normal user proves the seal.
    if (process.getuid?.() !== 0) {
      assert.throws(() => writeFileSync(join(staged.finalPath, 'references', 'guide.txt'), 'changed'), /EACCES|EPERM|permission denied/i)
      assert.throws(() => writeFileSync(join(staged.finalPath, 'references', 'new.txt'), 'new'), /EACCES|EPERM|permission denied/i)
    }
  }

  // A sealed tree is still replaceable: the host unseals it before removing.
  assert.deepEqual(await loadDirectorySkill(rt, { name: 'sealed-skill', description: 'Sealed.', bundleId: staged.bundleId }, validateCapabilityName).then(skill => skill.content), 'Body.')
  await discardDirectorySkill(rt, staged.bundleId)
  assert.equal(existsSync(staged.finalPath), false)
  assert.deepEqual(listStaged(home), [])
})

test('a skill folder holding a secret dotfile is refused, while environment templates stay allowed', async t => {
  const { root, home, rt } = makeEnv(t)
  for (const name of ['.env', '.env.local', '.ENV', '.npmrc', '.NPMRC', '.pypirc', '.netrc', '.NETRC']) {
    const src = join(root, `secret-skill-${name.replace(/\W/g, '')}`)
    mkdirSync(join(src, 'references'), { recursive: true })
    writeFileSync(join(src, 'SKILL.md'), '---\nname: secret-skill\ndescription: Holds a secret.\n---\nBody.\n')
    writeFileSync(join(src, name), 'TOKEN=halfdollar-EXAMPLE\n')
    await assert.rejects(stageDirectorySkill(rt, src, 'secret-skill', validateCapabilityName), /secret files/i, `${name} must be refused`)
    assert.deepEqual(listStaged(home), [], `${name} must leave nothing staged`)
  }

  const ok = join(root, 'template-skill')
  mkdirSync(join(ok, 'references'), { recursive: true })
  writeFileSync(join(ok, 'SKILL.md'), '---\nname: template-skill\ndescription: Templates.\n---\nBody.\n')
  for (const name of ['.env.example', '.env.sample', '.env.template']) writeFileSync(join(ok, name), 'TOKEN=\n')
  const staged = await stageDirectorySkill(rt, ok, 'template-skill', validateCapabilityName)
  await commitStagedDirectorySkill(staged)
  for (const name of ['.env.example', '.env.sample', '.env.template']) {
    assert.equal(existsSync(join(staged.finalPath, name)), true, `${name} must be copied`)
  }
  await discardDirectorySkill(rt, staged.bundleId)
})

test('sweepSkillBundles asks for live references per bundle so an import committing mid-sweep keeps its bundle', async t => {
  const { home, rt } = makeEnv(t)
  const capRoot = join(home, 'capability-skills')
  mkdirSync(capRoot, { recursive: true })
  const orphanUuid = '33333333-3333-4333-8333-333333333333'
  const liveUuid = '44444444-4444-4444-8444-444444444444'
  mkdirSync(join(capRoot, orphanUuid))
  mkdirSync(join(capRoot, liveUuid))

  // The first lookup answers before the import commits; the next one already sees it.
  const live = new Set()
  let calls = 0
  await sweepSkillBundles(rt, () => {
    calls += 1
    live.add(liveUuid)
    return live
  })
  assert.equal(calls, 2, 'the sweep must resolve references again for every candidate bundle')
  assert.equal(existsSync(join(capRoot, liveUuid)), true)
  assert.equal(existsSync(join(capRoot, orphanUuid)), false)
})
