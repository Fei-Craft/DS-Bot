import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkBuffer, getStagedEntries, parseStagedRawDiff, shouldExclude } from '../../scripts/check-format.mjs'

const REPO = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const REAL_SCANNER = join(REPO, 'scripts', 'scan.mjs')
const REAL_CHECK_FORMAT = join(REPO, 'scripts', 'check-format.mjs')
const REAL_SETUP_HOOKS = join(REPO, 'scripts', 'setup-hooks.mjs')
const REAL_PRE_COMMIT = join(REPO, '.githooks', 'pre-commit')

const roots = []
after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

function syntheticToken() {
  return ['gh', 'p_'].join('') + '7K9mN2pQ4rS6tU8vW0xY1zA3bC5dE7fG9hJ1'
}

let emptyGitConfigPath = null
function getEmptyGitConfig() {
  if (!emptyGitConfigPath) {
    const configDir = tempDir('ds-bot-hooks-gitconfig-')
    emptyGitConfigPath = join(configDir, 'gitconfig')
    writeFileSync(emptyGitConfigPath, '')
  }
  return emptyGitConfigPath
}

function gitEnv() {
  const emptyConfig = getEmptyGitConfig()
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: emptyConfig,
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_TERMINAL_PROMPT: '0',
  }
}

function runGit(cwd, args, input) {
  return spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: gitEnv(),
    ...(input !== undefined ? { input } : {}),
  })
}

function runNode(cwd, args) {
  return spawnSync(process.execPath, args, { cwd, encoding: 'utf8', env: gitEnv() })
}

function gitOk(cwd, args, input) {
  const res = runGit(cwd, args, input)
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}\n${res.stdout}`)
  return res.stdout
}

function copyLf(src, dest) {
  writeFileSync(dest, readFileSync(src, 'utf8').replaceAll('\r\n', '\n'))
}

function createHookTestRepo() {
  const repo = tempDir('ds-bot-hooks-repo-')
  gitOk(repo, ['init'])
  gitOk(repo, ['config', 'user.name', 'Hook Test'])
  gitOk(repo, ['config', 'user.email', 'hook@example.test'])
  gitOk(repo, ['config', 'core.autocrlf', 'false'])

  mkdirSync(join(repo, 'scripts'), { recursive: true })
  mkdirSync(join(repo, '.githooks'), { recursive: true })
  mkdirSync(join(repo, 'ds-bot'), { recursive: true })
  mkdirSync(join(repo, 'link', 'src'), { recursive: true })

  copyLf(REAL_SCANNER, join(repo, 'scripts', 'scan.mjs'))
  copyLf(REAL_CHECK_FORMAT, join(repo, 'scripts', 'check-format.mjs'))
  copyLf(REAL_SETUP_HOOKS, join(repo, 'scripts', 'setup-hooks.mjs'))
  copyLf(REAL_PRE_COMMIT, join(repo, '.githooks', 'pre-commit'))

  writeFileSync(join(repo, 'LICENSE'), 'Apache-2.0\n')
  writeFileSync(join(repo, 'ds-bot', 'LICENSE'), 'Apache-2.0\n')
  writeFileSync(join(repo, 'ds-bot', 'package.json'), `${JSON.stringify({
    name: 'ds-bot',
    files: ['LICENSE'],
    repository: 'https://github.com/Fei-Craft/DS-Bot',
    homepage: 'https://github.com/Fei-Craft/DS-Bot',
    bugs: 'https://github.com/Fei-Craft/DS-Bot/issues',
  }, null, 2)}\n`)
  for (const name of ['README.md', 'README.zh.md', 'CONTRIBUTING.md', 'CHANGELOG.md', 'AGENTS.md', '.gitignore']) {
    writeFileSync(join(repo, name), name === '.gitignore' ? '.scan-extra\n' : `# ${name}\n`)
  }
  writeFileSync(join(repo, 'link', 'src', 'index.ts'), 'export const ok = true\n')

  gitOk(repo, ['add', '.'])
  gitOk(repo, ['commit', '-m', 'initial'])

  const setup = runNode(repo, ['scripts/setup-hooks.mjs'])
  assert.equal(setup.status, 0, `setup-hooks.mjs failed: ${setup.stderr}\n${setup.stdout}`)
  assert.equal(gitOk(repo, ['config', '--get', 'core.hooksPath']).trim(), '.githooks')
  return repo
}

test('checkBuffer enforces .editorconfig rules, *.md/*.cmd modes, and Makefile/*.go tab exemptions', () => {
  assert.deepEqual(checkBuffer('src/ok.js', Buffer.from('const x = 1\n')), [])
  assert.deepEqual(checkBuffer('docs/note.md', Buffer.from('line with trailing spaces  \n')), [])
  assert.ok(checkBuffer('docs/NOTE.MD', Buffer.from('line with trailing spaces  \n')).some((v) => v.rule === 'trim_trailing_whitespace'))
  assert.deepEqual(checkBuffer('start.cmd', Buffer.from('@echo off\r\nexit /b 0\r\n')), [])
  assert.ok(checkBuffer('START.CMD', Buffer.from('@echo off\r\nexit /b 0\r\n')).some((v) => v.rule === 'end_of_line'))
  assert.deepEqual(checkBuffer('START.CMD', Buffer.from('@echo off\nexit /b 0\n')), [])
  assert.deepEqual(checkBuffer('START.CMD', Buffer.from('@echo off\nexit /b 0\n'), { staged: true }), [])
  // *.cmd requires CRLF in working-tree mode, but allows Git's LF-normalized index blobs in --staged mode.
  const cmdLfWorktree = checkBuffer('start.cmd', Buffer.from('@echo off\nexit /b 0\n'))
  assert.ok(cmdLfWorktree.some((v) => v.rule === 'end_of_line'))
  assert.deepEqual(checkBuffer('start.cmd', Buffer.from('@echo off\nexit /b 0\n'), { staged: true }), [])
  assert.deepEqual(checkBuffer('start.cmd', Buffer.from('@echo off\r\nexit /b 0\r\n'), { staged: true }), [])
  const cmdStagedMixed = checkBuffer('start.cmd', Buffer.from('@echo off\r\nexit /b 0\n'), { staged: true })
  assert.ok(cmdStagedMixed.some((v) => v.rule === 'end_of_line'))
  const cmdBareCr = checkBuffer('start.cmd', Buffer.from('@echo off\rexit /b 0\r\n'), { staged: true })
  assert.ok(cmdBareCr.some((v) => v.rule === 'end_of_line'))
  // Makefiles and Go files require hard tabs (exact match with .editorconfig).
  assert.deepEqual(checkBuffer('Makefile', Buffer.from('all:\n\techo ok\n')), [])
  assert.deepEqual(checkBuffer('sub/GNUmakefile', Buffer.from('all:\n\techo ok\n')), [])
  assert.deepEqual(checkBuffer('makefile', Buffer.from('all:\n\techo ok\n')), [])
  assert.deepEqual(checkBuffer('rules.mk', Buffer.from('all:\n\techo ok\n')), [])
  assert.deepEqual(checkBuffer('cmd/main.go', Buffer.from('package main\nfunc main() {\n\tprintln("ok")\n}\n')), [])
  assert.ok(checkBuffer('Makefile.dev', Buffer.from('all:\n\techo ok\n')).some((v) => v.rule === 'indent_style'))
  assert.ok(checkBuffer('cmd/main.GO', Buffer.from('package main\nfunc main() {\n\tprintln("ok")\n}\n')).some((v) => v.rule === 'indent_style'))
  assert.ok(checkBuffer('rules.MK', Buffer.from('all:\n\techo ok\n')).some((v) => v.rule === 'indent_style'))
  assert.deepEqual(checkBuffer('bin/data', Buffer.from([0x00, 0x01, 0x02])), [])

  const bom = checkBuffer('src/bom.js', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('x\n')]))
  assert.ok(bom.some((v) => v.rule === 'charset'))

  const utf16Le = checkBuffer('src/utf16le.js', Buffer.from([0xff, 0xfe, 0x78, 0x00, 0x0a, 0x00]))
  assert.ok(utf16Le.some((v) => v.rule === 'charset' && /UTF-16 LE/.test(v.message)))
  const utf16Be = checkBuffer('src/utf16be.js', Buffer.from([0xfe, 0xff, 0x00, 0x78, 0x00, 0x0a]))
  assert.ok(utf16Be.some((v) => v.rule === 'charset' && /UTF-16 BE/.test(v.message)))
  const utf32Le = checkBuffer('src/utf32le.js', Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x78, 0x00, 0x00, 0x00]))
  assert.ok(utf32Le.some((v) => v.rule === 'charset' && /UTF-32 LE/.test(v.message)))
  const utf32Be = checkBuffer('src/utf32be.js', Buffer.from([0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x78]))
  assert.ok(utf32Be.some((v) => v.rule === 'charset' && /UTF-32 BE/.test(v.message)))

  const invalidUtf8 = checkBuffer('src/bad.txt', Buffer.from([0x80, 0xfe, 0x0a]))
  assert.ok(invalidUtf8.some((v) => v.rule === 'charset'))

  const crlf = checkBuffer('src/crlf.js', Buffer.from('const x = 1\r\n'))
  assert.ok(crlf.some((v) => v.rule === 'end_of_line'))

  const noNewline = checkBuffer('src/eof.js', Buffer.from('const x = 1'))
  assert.ok(noNewline.some((v) => v.rule === 'insert_final_newline'))

  const emptyFile = checkBuffer('src/empty.js', Buffer.alloc(0))
  assert.ok(emptyFile.some((v) => v.rule === 'insert_final_newline'))

  assert.deepEqual(checkBuffer('src/win-autocrlf.js', Buffer.from('const x = 1\r\n'), { allowCrlf: true }), [])
  assert.deepEqual(checkBuffer('src/win-autocrlf-lf.js', Buffer.from('const x = 1\nconst y = 2\n'), { allowCrlf: true }), [])
  const autoCrlfBareCr = checkBuffer('src/win-autocrlf.js', Buffer.from('const x = 1\rconst y = 2\r\n'), { allowCrlf: true })
  assert.ok(autoCrlfBareCr.some((v) => v.rule === 'end_of_line'))
  const autoCrlfMixed = checkBuffer('src/win-autocrlf.js', Buffer.from('const x = 1\r\nconst y = 2\n'), { allowCrlf: true })
  assert.ok(autoCrlfMixed.some((v) => v.rule === 'end_of_line'))

  const tabIndent = checkBuffer('src/tab.js', Buffer.from('\tconst x = 1\n'))
  assert.ok(tabIndent.some((v) => v.rule === 'indent_style'))

  const trailing = checkBuffer('src/ws.js', Buffer.from('const x = 1   \n'))
  assert.ok(trailing.some((v) => v.rule === 'trim_trailing_whitespace'))
})

test('shouldExclude skips generated bundles, lockfiles, fixtures, and binaries', () => {
  assert.equal(shouldExclude('ds-bot/client.js'), true)
  assert.equal(shouldExclude('ds-bot/assets/deep-view-rich.js'), true)
  assert.equal(shouldExclude('ds-bot/office.js'), true)
  assert.equal(shouldExclude('ds-bot/link.js'), true)
  assert.equal(shouldExclude('ds-bot/src/shared/release-notes-generated.js'), true)
  assert.equal(shouldExclude('ds-bot/package-lock.json'), true)
  assert.equal(shouldExclude('pkg/test/fixtures/cookies/cookies.crlf-bom.txt'), true)
  assert.equal(shouldExclude('ds-bot/assets/fonts/OFL-source-serif-4.txt'), true)
  assert.equal(shouldExclude('ds-bot/assets/pwa/icon-192.png'), true)
  assert.equal(shouldExclude('ds-bot\\client.js'), true)
  assert.equal(shouldExclude('ds-bot\\src\\host\\turns.js'), false)
  assert.equal(shouldExclude('ds-bot/src/host/turns.js'), false)
  assert.equal(shouldExclude('scripts/check-format.mjs'), false)
  assert.deepEqual(checkBuffer('src\\ok.js', Buffer.from('const x = 1\n')), [])
  const winCrlf = checkBuffer('src\\crlf.js', Buffer.from('const x = 1\r\n'))
  assert.equal(winCrlf[0]?.file, 'src/crlf.js')
  assert.equal(winCrlf[0]?.rule, 'end_of_line')
})

test('pre-commit hook strictly checks staged snapshot for format and leak-scan violations', () => {
  const repo = createHookTestRepo()

  // 1. Clean commit succeeds even with unstaged formatting & secret violations in working tree,
  //    and without ds-bot/dev/harness installed.
  writeFileSync(join(repo, 'ds-bot', 'clean.js'), 'export const a = 1\n')
  gitOk(repo, ['add', 'ds-bot/clean.js'])
  writeFileSync(join(repo, 'ds-bot', 'clean.js'), `export const wip = '${syntheticToken()}'   \n`)
  const cleanCommit = runGit(repo, ['commit', '-m', 'clean staged change with dirty worktree'])
  assert.equal(cleanCommit.status, 0, `clean staged commit failed: ${cleanCommit.stderr}\n${cleanCommit.stdout}`)
  gitOk(repo, ['checkout', '--', 'ds-bot/clean.js'])

  // 2. Trailing whitespace in staged index blocks commit even when working tree is fixed.
  writeFileSync(join(repo, 'bad-ws.js'), 'export const ws = 1   \n')
  gitOk(repo, ['add', 'bad-ws.js'])
  writeFileSync(join(repo, 'bad-ws.js'), 'export const ws = 1\n')
  const wsCommit = runGit(repo, ['commit', '-m', 'trailing ws'])
  assert.notEqual(wsCommit.status, 0, 'commit with staged trailing whitespace must fail')
  assert.match(`${wsCommit.stdout}\n${wsCommit.stderr}`, /trim_trailing_whitespace/)
  gitOk(repo, ['reset', 'HEAD', 'bad-ws.js'])

  // 3. Missing final newline blocks commit.
  writeFileSync(join(repo, 'no-eof.js'), 'export const eof = 1')
  gitOk(repo, ['add', 'no-eof.js'])
  const eofCommit = runGit(repo, ['commit', '-m', 'missing newline'])
  assert.notEqual(eofCommit.status, 0, 'commit with missing final newline must fail')
  assert.match(`${eofCommit.stdout}\n${eofCommit.stderr}`, /insert_final_newline/)
  gitOk(repo, ['reset', 'HEAD', 'no-eof.js'])

  // 4. Tab indentation blocks commit.
  writeFileSync(join(repo, 'tab.js'), '\texport const tab = 1\n')
  gitOk(repo, ['add', 'tab.js'])
  const tabCommit = runGit(repo, ['commit', '-m', 'tab indent'])
  assert.notEqual(tabCommit.status, 0, 'commit with tab indent must fail')
  assert.match(`${tabCommit.stdout}\n${tabCommit.stderr}`, /indent_style/)
  gitOk(repo, ['reset', 'HEAD', 'tab.js'])

  // 5. Leak-scan violation in staged file blocks commit (even if removed from working tree).
  writeFileSync(join(repo, 'leak.js'), `export const key = '${syntheticToken()}'\n`)
  gitOk(repo, ['add', 'leak.js'])
  writeFileSync(join(repo, 'leak.js'), 'export const key = "clean"\n')
  const leakCommit = runGit(repo, ['commit', '-m', 'leak'])
  assert.notEqual(leakCommit.status, 0, 'commit with staged leak-scan finding must fail')
  assert.match(`${leakCommit.stdout}\n${leakCommit.stderr}`, /secret-github/)
  gitOk(repo, ['reset', 'HEAD', 'leak.js'])

  // 6. Deleting a required root file is still caught by scan.mjs.
  gitOk(repo, ['rm', 'LICENSE'])
  const rmLicenseCommit = runGit(repo, ['commit', '-m', 'remove license'])
  assert.notEqual(rmLicenseCommit.status, 0, 'deleting LICENSE must be blocked by leak/hygiene scan')
  assert.match(`${rmLicenseCommit.stdout}\n${rmLicenseCommit.stderr}`, /no LICENSE at the root/)
  gitOk(repo, ['reset', 'HEAD', 'LICENSE'])
  gitOk(repo, ['checkout', '--', 'LICENSE'])

  // 7. Non-ASCII paths work cleanly for both pass and fail cases even with core.quotepath=true.
  gitOk(repo, ['config', 'core.quotepath', 'true'])
  writeFileSync(join(repo, '中文干净.js'), 'export const zhOk = 1\n')
  gitOk(repo, ['add', '中文干净.js'])
  const nonAsciiOkCommit = runGit(repo, ['commit', '-m', 'clean non-ascii path'])
  assert.equal(nonAsciiOkCommit.status, 0, `clean non-ASCII commit failed: ${nonAsciiOkCommit.stderr}\n${nonAsciiOkCommit.stdout}`)

  writeFileSync(join(repo, 'ds-bot', '中文文件.js'), `export const zhLeak = '${syntheticToken()}'\n`)
  gitOk(repo, ['add', 'ds-bot/中文文件.js'])
  const nonAsciiFailCommit = runGit(repo, ['commit', '-m', 'non-ascii leak path'])
  assert.notEqual(nonAsciiFailCommit.status, 0, 'non-ASCII path with staged secret must fail')
  assert.match(`${nonAsciiFailCommit.stdout}\n${nonAsciiFailCommit.stderr}`, /secret-github/)
  gitOk(repo, ['reset', 'HEAD', 'ds-bot/中文文件.js'])

  // 8. Paths with spaces are checked by --staged and leak scan, and allowed when clean.
  writeFileSync(join(repo, 'space file.js'), 'export const sp = 1   \n')
  gitOk(repo, ['add', 'space file.js'])
  const spaceFailCommit = runGit(repo, ['commit', '-m', 'space path bad ws'])
  assert.notEqual(spaceFailCommit.status, 0, 'staged file with spaces and trailing whitespace must fail')
  assert.match(`${spaceFailCommit.stdout}\n${spaceFailCommit.stderr}`, /trim_trailing_whitespace/)
  writeFileSync(join(repo, 'space file.js'), 'export const sp = 1\n')
  gitOk(repo, ['add', 'space file.js'])
  const spaceOkCommit = runGit(repo, ['commit', '-m', 'space path clean'])
  assert.equal(spaceOkCommit.status, 0, `clean commit with spaces in path failed: ${spaceOkCommit.stderr}\n${spaceOkCommit.stdout}`)

  // 9. Typechange (T): symlink replaced by regular file is checked by both --staged format and leak scan;
  //    regular file replaced by a dangling symlink does not crash sparse scan.mjs.
  //    Stage 100644 explicitly via --cacheinfo so Windows (core.symlinks=false) records a real 120000->100644 typechange.
  const stageRegularFile = (relPath, content) => {
    const sha = gitOk(repo, ['hash-object', '-w', '--stdin'], content).trim()
    gitOk(repo, ['update-index', '--replace', '--cacheinfo', `100644,${sha},${relPath}`])
  }

  const targetSha = gitOk(repo, ['hash-object', '-w', '--stdin'], 'nonexistent-target\n').trim()
  gitOk(repo, ['update-index', '--add', '--cacheinfo', `120000,${targetSha},scripts/run`])
  const addLinkCommit = runGit(repo, ['commit', '-m', 'add symlink entry'])
  assert.equal(addLinkCommit.status, 0, `commit adding symlink failed: ${addLinkCommit.stderr}\n${addLinkCommit.stdout}`)

  stageRegularFile('scripts/run', 'export const ok = 1   \n')
  const typechangeWsCommit = runGit(repo, ['commit', '-m', 'typechange with trailing ws'])
  assert.notEqual(typechangeWsCommit.status, 0, 'typechange symlink->file with trailing whitespace must fail')
  assert.match(`${typechangeWsCommit.stdout}\n${typechangeWsCommit.stderr}`, /trim_trailing_whitespace/)

  stageRegularFile('scripts/run', `export const k = '${syntheticToken()}'\n`)
  const typechangeLeakCommit = runGit(repo, ['commit', '-m', 'typechange with secret'])
  assert.notEqual(typechangeLeakCommit.status, 0, 'typechange symlink->file with secret must fail')
  assert.match(`${typechangeLeakCommit.stdout}\n${typechangeLeakCommit.stderr}`, /secret-github/)

  stageRegularFile('scripts/run', 'export const ok = 1\n')
  const typechangeCleanCommit = runGit(repo, ['commit', '-m', 'typechange clean regular file'])
  assert.equal(typechangeCleanCommit.status, 0, `clean typechange commit failed: ${typechangeCleanCommit.stderr}\n${typechangeCleanCommit.stdout}`)
  assert.match(gitOk(repo, ['ls-tree', 'HEAD', 'scripts/run']), /^100644 blob /)

  gitOk(repo, ['update-index', '--replace', '--cacheinfo', `120000,${targetSha},scripts/run`])
  const reverseTypechangeCommit = runGit(repo, ['commit', '-m', 'typechange regular file back to dangling symlink'])
  assert.equal(reverseTypechangeCommit.status, 0, `file->symlink typechange failed: ${reverseTypechangeCommit.stderr}\n${reverseTypechangeCommit.stdout}`)

  // 9b. Replacing a required root metadata file (e.g. LICENSE) with a dangling symlink must not crash scan.mjs with ENOENT.
  gitOk(repo, ['update-index', '--replace', '--cacheinfo', `120000,${targetSha},LICENSE`])
  const metaSymlinkCommit = runGit(repo, ['commit', '-m', 'replace LICENSE with dangling symlink'])
  assert.notEqual(metaSymlinkCommit.status, 0, 'replacing LICENSE with a dangling symlink must be blocked by scan.mjs')
  assert.doesNotMatch(`${metaSymlinkCommit.stdout}\n${metaSymlinkCommit.stderr}`, /ENOENT/)
  assert.match(`${metaSymlinkCommit.stdout}\n${metaSymlinkCommit.stderr}`, /no LICENSE at the root/)
  gitOk(repo, ['reset', 'HEAD', 'LICENSE'])
  gitOk(repo, ['checkout', '--', 'LICENSE'])

  // 9c. Staging symlinks (120000) matching FORBIDDEN_FILES must be blocked by pre-commit consistently with CI scan.mjs.
  const forbiddenLinks = ['.env', 'spec', 'node_modules', '.scan-extra']
  for (const forbiddenLink of forbiddenLinks) {
    gitOk(repo, ['update-index', '--add', '--cacheinfo', `120000,${targetSha},${forbiddenLink}`])
  }
  const forbiddenLinkCommit = runGit(repo, ['commit', '-m', 'add forbidden symlinks'])
  assert.notEqual(forbiddenLinkCommit.status, 0, 'staged forbidden symlinks must be blocked by pre-commit leak scan')
  const forbiddenLinkOut = `${forbiddenLinkCommit.stdout}\n${forbiddenLinkCommit.stderr}`
  assert.match(forbiddenLinkOut, /- forbidden-file: 4 in 4 files/)
  for (const forbiddenLink of forbiddenLinks) {
    assert.match(forbiddenLinkOut, new RegExp(`^\\s+${forbiddenLink.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+`, 'm'))
  }
  gitOk(repo, ['reset', 'HEAD', '--', ...forbiddenLinks])

  // 9d. Staging symlinks (120000) whose target contains personal or non-public paths must be blocked by pre-commit TEXT_RULES.
  const personalTarget = ['', 'home', 'alice', 'notes.md'].join('/')
  const personalTargetSha = gitOk(repo, ['hash-object', '-w', '--stdin'], personalTarget).trim()
  const nonPublicTargetSha = gitOk(repo, ['hash-object', '-w', '--stdin'], '../spec/internal.md').trim()
  gitOk(repo, ['update-index', '--add', '--cacheinfo', `120000,${personalTargetSha},docs/notes.md`])
  gitOk(repo, ['update-index', '--add', '--cacheinfo', `120000,${nonPublicTargetSha},docs/internal.md`])
  const sensitiveTargetCommit = runGit(repo, ['commit', '-m', 'add symlinks with sensitive targets'])
  assert.notEqual(sensitiveTargetCommit.status, 0, 'staged symlinks with personal/non-public targets must be blocked by pre-commit')
  const sensitiveTargetOut = `${sensitiveTargetCommit.stdout}\n${sensitiveTargetCommit.stderr}`
  assert.match(sensitiveTargetOut, /personal-path/)
  assert.match(sensitiveTargetOut, /not-public-path-in-docs/)
  gitOk(repo, ['reset', 'HEAD', '--', 'docs/notes.md', 'docs/internal.md'])

  // 10. Intent-to-add (`git add -N`) entries are ignored by --staged and pre-commit.
  writeFileSync(join(repo, 'intent-only.js'), '')
  gitOk(repo, ['add', '-N', 'intent-only.js'])
  const itaStagedCheck = runNode(repo, ['scripts/check-format.mjs', '--staged'])
  assert.equal(itaStagedCheck.status, 0, `check-format --staged must ignore git add -N entries: ${itaStagedCheck.stderr}\n${itaStagedCheck.stdout}`)
  assert.match(itaStagedCheck.stdout, /0 staged file\(s\) checked/)
  writeFileSync(join(repo, 'with-ita.js'), 'export const ok = 1\n')
  gitOk(repo, ['add', 'with-ita.js'])
  const itaCommit = runGit(repo, ['commit', '-m', 'commit alongside intent-to-add file'])
  assert.equal(itaCommit.status, 0, `commit alongside git add -N entry failed: ${itaCommit.stderr}\n${itaCommit.stdout}`)
  gitOk(repo, ['reset', 'HEAD', 'intent-only.js'])
})

test('pre-commit hook aborts when staged file enumeration fails instead of silently passing', () => {
  const repo = createHookTestRepo()
  writeFileSync(join(repo, 'leak-enum-fail.js'), `export const key = '${syntheticToken()}'\n`)
  gitOk(repo, ['add', 'leak-enum-fail.js'])

  // Simulate check-format --staged succeeding while getStagedEntries() fails during leak-scan export.
  writeFileSync(
    join(repo, 'scripts', 'check-format.mjs'),
    'export function getStagedEntries() { throw new Error("simulated-staged-enum-failure") }\n',
  )
  const res = runGit(repo, ['commit', '-m', 'must abort on enumeration failure'])
  assert.notEqual(res.status, 0, 'pre-commit must abort when staged file enumeration fails')
  assert.match(`${res.stdout}\n${res.stderr}`, /simulated-staged-enum-failure/)
})

test('full-tree check-format.mjs respects core.autocrlf=true without relaxing eol=lf or other rules', () => {
  const repo = createHookTestRepo()
  writeFileSync(join(repo, '.gitattributes'), '*.sh text eol=lf\n')
  writeFileSync(join(repo, 'src.js'), 'export const v = 1\n')
  writeFileSync(join(repo, 'run.sh'), '#!/bin/sh\necho ok\n')
  gitOk(repo, ['add', '.gitattributes', 'src.js', 'run.sh'])
  const baseCommit = runGit(repo, ['commit', '-m', 'add files'])
  assert.equal(baseCommit.status, 0, baseCommit.stderr)

  // Simulate Windows core.autocrlf=true (and Git boolean aliases 1/yes/on) where
  // tracked LF .js files have CRLF in working tree.
  writeFileSync(join(repo, 'src.js'), 'export const v = 1\r\n')
  for (const truthy of ['true', '1', 'yes', 'on']) {
    gitOk(repo, ['config', 'core.autocrlf', truthy])
    const okRes = runNode(repo, ['scripts/check-format.mjs'])
    assert.equal(okRes.status, 0, `check-format should pass under core.autocrlf=${truthy} for LF-indexed CRLF worktree: ${okRes.stderr}\n${okRes.stdout}`)
  }

  // Non-true values (including input and falsey aliases) still reject CRLF in working tree.
  for (const falsy of ['input', 'false', '0', 'no', 'off']) {
    gitOk(repo, ['config', 'core.autocrlf', falsy])
    const failRes = runNode(repo, ['scripts/check-format.mjs'])
    assert.notEqual(failRes.status, 0, `check-format must reject CRLF under core.autocrlf=${falsy}`)
    assert.match(`${failRes.stdout}\n${failRes.stderr}`, /end_of_line/)
    assert.doesNotMatch(failRes.stderr, /bad boolean config value/)
  }

  gitOk(repo, ['config', 'core.autocrlf', 'true'])

  // Trailing whitespace is still caught even under core.autocrlf=true.
  writeFileSync(join(repo, 'src.js'), 'export const v = 1   \r\n')
  const wsRes = runNode(repo, ['scripts/check-format.mjs'])
  assert.notEqual(wsRes.status, 0, 'trailing whitespace must still fail under core.autocrlf=true')
  assert.match(`${wsRes.stdout}\n${wsRes.stderr}`, /trim_trailing_whitespace/)
  writeFileSync(join(repo, 'src.js'), 'export const v = 1\r\n')

  // Mixed CRLF and LF in the same working-tree file is rejected even under core.autocrlf=true.
  writeFileSync(join(repo, 'src.js'), 'export const v = 1\r\nexport const w = 2\n')
  const mixedRes = runNode(repo, ['scripts/check-format.mjs'])
  assert.notEqual(mixedRes.status, 0, 'mixed CRLF and LF must fail under core.autocrlf=true')
  assert.match(`${mixedRes.stdout}\n${mixedRes.stderr}`, /end_of_line/)
  writeFileSync(join(repo, 'src.js'), 'export const v = 1\r\n')

  // Files with explicit eol=lf in .gitattributes (*.sh) still reject CRLF.
  writeFileSync(join(repo, 'run.sh'), '#!/bin/sh\r\necho ok\r\n')
  const shRes = runNode(repo, ['scripts/check-format.mjs'])
  assert.notEqual(shRes.status, 0, '*.sh (eol=lf) must still fail on CRLF even under core.autocrlf=true')
  assert.match(`${shRes.stdout}\n${shRes.stderr}`, /end_of_line/)
  writeFileSync(join(repo, 'run.sh'), '#!/bin/sh\necho ok\n')

  // Files whose index blob actually contains CRLF (i/crlf) still fail.
  const crlfSha = gitOk(repo, ['hash-object', '-w', '--stdin'], 'export const bad = 1\r\n').trim()
  gitOk(repo, ['update-index', '--cacheinfo', `100644,${crlfSha},src.js`])
  const idxCrlfRes = runNode(repo, ['scripts/check-format.mjs'])
  assert.notEqual(idxCrlfRes.status, 0, 'CRLF stored in index (i/crlf) must still fail under core.autocrlf=true')
  assert.match(`${idxCrlfRes.stdout}\n${idxCrlfRes.stderr}`, /end_of_line/)
})

test('setup-hooks.mjs is idempotent and refuses to overwrite custom core.hooksPath without --force', () => {
  const repo = createHookTestRepo()

  // Already configured to .githooks -> succeeds idempotently.
  const idempotent = runNode(repo, ['scripts/setup-hooks.mjs'])
  assert.equal(idempotent.status, 0, `idempotent setup-hooks failed: ${idempotent.stderr}\n${idempotent.stdout}`)
  assert.equal(gitOk(repo, ['config', '--local', '--get', 'core.hooksPath']).trim(), '.githooks')

  // Local custom core.hooksPath -> refused without --force, preserved, then overwritten with --force.
  gitOk(repo, ['config', '--local', 'core.hooksPath', '.custom-hooks'])
  const refuseLocal = runNode(repo, ['scripts/setup-hooks.mjs'])
  assert.notEqual(refuseLocal.status, 0, 'setup-hooks must refuse to overwrite custom local core.hooksPath without --force')
  assert.match(refuseLocal.stderr, /--force/)
  assert.equal(gitOk(repo, ['config', '--local', '--get', 'core.hooksPath']).trim(), '.custom-hooks')

  const forceLocal = runNode(repo, ['scripts/setup-hooks.mjs', '--force'])
  assert.equal(forceLocal.status, 0, `setup-hooks --force failed: ${forceLocal.stderr}\n${forceLocal.stdout}`)
  assert.equal(gitOk(repo, ['config', '--local', '--get', 'core.hooksPath']).trim(), '.githooks')

  // Global custom core.hooksPath with no local setting -> refused without --force, overridden with --force.
  gitOk(repo, ['config', '--local', '--unset', 'core.hooksPath'])
  const globalCfgDir = tempDir('ds-bot-hooks-global-')
  const globalCfg = join(globalCfgDir, 'gitconfig')
  writeFileSync(globalCfg, '[core]\n  hooksPath = /custom/global/hooks\n')
  const envWithGlobal = { ...gitEnv(), GIT_CONFIG_GLOBAL: globalCfg }

  const refuseGlobal = spawnSync(process.execPath, ['scripts/setup-hooks.mjs'], {
    cwd: repo,
    encoding: 'utf8',
    env: envWithGlobal,
  })
  assert.notEqual(refuseGlobal.status, 0, 'setup-hooks must refuse to override custom global core.hooksPath without --force')
  assert.match(refuseGlobal.stderr, /--force/)

  const forceGlobal = spawnSync(process.execPath, ['scripts/setup-hooks.mjs', '--force'], {
    cwd: repo,
    encoding: 'utf8',
    env: envWithGlobal,
  })
  assert.equal(forceGlobal.status, 0, `setup-hooks --force with global hooksPath failed: ${forceGlobal.stderr}\n${forceGlobal.stdout}`)
  assert.equal(gitOk(repo, ['config', '--local', '--get', 'core.hooksPath']).trim(), '.githooks')

  // Worktree custom core.hooksPath (higher precedence than --local) -> refused without --force,
  // overridden in worktree config with --force so effective core.hooksPath becomes .githooks.
  gitOk(repo, ['config', '--local', 'extensions.worktreeConfig', 'true'])
  gitOk(repo, ['config', '--worktree', 'core.hooksPath', '/custom/worktree/hooks'])
  const refuseWorktree = runNode(repo, ['scripts/setup-hooks.mjs'])
  assert.notEqual(refuseWorktree.status, 0, 'setup-hooks must refuse when worktree core.hooksPath overrides local .githooks')
  assert.match(refuseWorktree.stderr, /--force/)
  assert.equal(gitOk(repo, ['config', '--get', 'core.hooksPath']).trim(), '/custom/worktree/hooks')

  const forceWorktree = runNode(repo, ['scripts/setup-hooks.mjs', '--force'])
  assert.equal(forceWorktree.status, 0, `setup-hooks --force with worktree hooksPath failed: ${forceWorktree.stderr}\n${forceWorktree.stdout}`)
  assert.equal(gitOk(repo, ['config', '--worktree', '--get', 'core.hooksPath']).trim(), '.githooks')
  assert.equal(gitOk(repo, ['config', '--get', 'core.hooksPath']).trim(), '.githooks')

  // When both --local and --worktree have custom values, --force updates --worktree to .githooks,
  // leaves --local intact for other worktrees with an informational note, and subsequent non-forced
  // and --force runs remain idempotent instead of failing in a loop.
  gitOk(repo, ['config', '--local', 'core.hooksPath', '.custom-local'])
  gitOk(repo, ['config', '--worktree', 'core.hooksPath', '.custom-wt'])
  const forceBoth = runNode(repo, ['scripts/setup-hooks.mjs', '--force'])
  assert.equal(forceBoth.status, 0, `setup-hooks --force with custom local+worktree failed: ${forceBoth.stderr}\n${forceBoth.stdout}`)
  assert.equal(gitOk(repo, ['config', '--worktree', '--get', 'core.hooksPath']).trim(), '.githooks')
  assert.equal(gitOk(repo, ['config', '--local', '--get', 'core.hooksPath']).trim(), '.custom-local')
  assert.match(forceBoth.stdout, /shadowed by worktree config/)

  const idempotentAfterWorktree = runNode(repo, ['scripts/setup-hooks.mjs'])
  assert.equal(idempotentAfterWorktree.status, 0, `non-forced setup-hooks must be idempotent when worktree=.githooks shadows custom local: ${idempotentAfterWorktree.stderr}\n${idempotentAfterWorktree.stdout}`)
  assert.equal(gitOk(repo, ['config', '--local', '--get', 'core.hooksPath']).trim(), '.custom-local')
  assert.match(idempotentAfterWorktree.stdout, /shadowed by worktree config/)

  const forceAlreadyWorktree = runNode(repo, ['scripts/setup-hooks.mjs', '--force'])
  assert.equal(forceAlreadyWorktree.status, 0, `forced setup-hooks when worktree is already .githooks failed: ${forceAlreadyWorktree.stderr}\n${forceAlreadyWorktree.stdout}`)
  assert.equal(gitOk(repo, ['config', '--local', '--get', 'core.hooksPath']).trim(), '.custom-local')
  assert.match(forceAlreadyWorktree.stdout, /shadowed by worktree config/)

  // Empty-string core.hooksPath (which disables hooks in Git) in worktree/local/global scopes
  // must be refused without --force without mutating --local, and fixed with --force.
  gitOk(repo, ['config', '--local', '--unset', 'core.hooksPath'])
  gitOk(repo, ['config', '--worktree', 'core.hooksPath', ''])
  const refuseEmptyWorktree = runNode(repo, ['scripts/setup-hooks.mjs'])
  assert.notEqual(refuseEmptyWorktree.status, 0, 'setup-hooks must refuse empty worktree core.hooksPath without --force')
  assert.match(refuseEmptyWorktree.stderr, /--force/)
  assert.notEqual(runGit(repo, ['config', '--local', '--get', 'core.hooksPath']).status, 0, 'empty worktree refusal must not mutate --local core.hooksPath')

  const forceEmptyWorktree = runNode(repo, ['scripts/setup-hooks.mjs', '--force'])
  assert.equal(forceEmptyWorktree.status, 0, `setup-hooks --force on empty worktree failed: ${forceEmptyWorktree.stderr}\n${forceEmptyWorktree.stdout}`)
  assert.equal(gitOk(repo, ['config', '--worktree', '--get', 'core.hooksPath']).trim(), '.githooks')
  assert.equal(gitOk(repo, ['config', '--get', 'core.hooksPath']).trim(), '.githooks')
  assert.notEqual(runGit(repo, ['config', '--local', '--get', 'core.hooksPath']).status, 0, 'fixing worktree core.hooksPath must not mutate unset --local')

  // Empty-string global core.hooksPath -> refused without --force without mutating --local, overridden with --force.
  gitOk(repo, ['config', '--worktree', '--unset', 'core.hooksPath'])
  const emptyGlobalCfg = join(globalCfgDir, 'gitconfig-empty')
  writeFileSync(emptyGlobalCfg, '[core]\n  hooksPath =\n')
  const envWithEmptyGlobal = { ...gitEnv(), GIT_CONFIG_GLOBAL: emptyGlobalCfg }
  const refuseEmptyGlobal = spawnSync(process.execPath, ['scripts/setup-hooks.mjs'], {
    cwd: repo,
    encoding: 'utf8',
    env: envWithEmptyGlobal,
  })
  assert.notEqual(refuseEmptyGlobal.status, 0, 'setup-hooks must refuse empty global core.hooksPath without --force')
  assert.match(refuseEmptyGlobal.stderr, /--force/)
  assert.notEqual(runGit(repo, ['config', '--local', '--get', 'core.hooksPath']).status, 0, 'empty global refusal must not mutate --local core.hooksPath')

  const forceEmptyGlobal = spawnSync(process.execPath, ['scripts/setup-hooks.mjs', '--force'], {
    cwd: repo,
    encoding: 'utf8',
    env: envWithEmptyGlobal,
  })
  assert.equal(forceEmptyGlobal.status, 0, `setup-hooks --force on empty global failed: ${forceEmptyGlobal.stderr}\n${forceEmptyGlobal.stdout}`)
  assert.equal(gitOk(repo, ['config', '--local', '--get', 'core.hooksPath']).trim(), '.githooks')

  // Higher-precedence env override that cannot be cleared by git config -> fails closed non-zero
  // both with and without --force, never suggests --force, and never mutates local/worktree config.
  gitOk(repo, ['config', '--local', 'core.hooksPath', '.custom-before-env'])
  gitOk(repo, ['config', '--worktree', 'core.hooksPath', '.custom-worktree-before-env'])
  const envOverride = {
    ...gitEnv(),
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: '/forced/env/hooks',
  }
  const failEnvOverrideNoForce = spawnSync(process.execPath, ['scripts/setup-hooks.mjs'], {
    cwd: repo,
    encoding: 'utf8',
    env: envOverride,
  })
  assert.notEqual(failEnvOverrideNoForce.status, 0, 'setup-hooks without --force must exit non-zero on env override')
  assert.match(failEnvOverrideNoForce.stderr, /command\/environment/)
  assert.doesNotMatch(failEnvOverrideNoForce.stderr, /--force/)
  assert.equal(gitOk(repo, ['config', '--local', '--get', 'core.hooksPath']).trim(), '.custom-before-env')
  assert.equal(gitOk(repo, ['config', '--worktree', '--get', 'core.hooksPath']).trim(), '.custom-worktree-before-env')

  const failEnvOverride = spawnSync(process.execPath, ['scripts/setup-hooks.mjs', '--force'], {
    cwd: repo,
    encoding: 'utf8',
    env: envOverride,
  })
  assert.notEqual(failEnvOverride.status, 0, 'setup-hooks --force must exit non-zero if effective core.hooksPath is overridden by env')
  assert.match(failEnvOverride.stderr, /overridden/)
  assert.equal(gitOk(repo, ['config', '--local', '--get', 'core.hooksPath']).trim(), '.custom-before-env')
  assert.equal(gitOk(repo, ['config', '--worktree', '--get', 'core.hooksPath']).trim(), '.custom-worktree-before-env')

  // Empty-string command-scope env override must also fail closed without mutating local/worktree config.
  // Use GIT_CONFIG_PARAMETERS (non-empty env var) rather than GIT_CONFIG_VALUE_0="" so Windows MSVCRT
  // getenv() does not drop the empty env var before Git parses it.
  const emptyEnvOverride = {
    ...gitEnv(),
    GIT_CONFIG_PARAMETERS: "'core.hooksPath='",
  }
  for (const setupArgs of [['scripts/setup-hooks.mjs'], ['scripts/setup-hooks.mjs', '--force']]) {
    const failEmptyEnv = spawnSync(process.execPath, setupArgs, {
      cwd: repo,
      encoding: 'utf8',
      env: emptyEnvOverride,
    })
    assert.notEqual(failEmptyEnv.status, 0, `setup-hooks ${setupArgs.join(' ')} must exit non-zero on empty env override`)
    assert.match(failEmptyEnv.stderr, /command\/environment/)
    assert.equal(gitOk(repo, ['config', '--local', '--get', 'core.hooksPath']).trim(), '.custom-before-env')
    assert.equal(gitOk(repo, ['config', '--worktree', '--get', 'core.hooksPath']).trim(), '.custom-worktree-before-env')
  }

  // Git < 2.26 fallback (where `git config --show-scope` is unsupported):
  // command/env override with --force must still fail closed before mutating local/worktree config.
  if (process.platform !== 'win32') {
    const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim()
    assert.ok(realGit, 'expected git on PATH')
    const shimDir = tempDir('ds-bot-git-shim-')
    const gitShim = join(shimDir, 'git')
    writeFileSync(
      gitShim,
      `#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = "--show-scope" ]; then\n    echo "error: unknown option \\\`show-scope'" >&2\n    exit 129\n  fi\ndone\nexec "${realGit}" "$@"\n`,
      { mode: 0o755 },
    )
    const oldGitEnv = {
      ...gitEnv(),
      PATH: `${shimDir}:${process.env.PATH ?? ''}`,
      GIT_CONFIG_PARAMETERS: "'core.hooksPath=/forced/old-git-env'",
    }
    const failOldGit = spawnSync(process.execPath, ['scripts/setup-hooks.mjs', '--force'], {
      cwd: repo,
      encoding: 'utf8',
      env: oldGitEnv,
    })
    assert.notEqual(failOldGit.status, 0, 'setup-hooks --force must fail closed on Git < 2.26 with command/env override')
    assert.match(failOldGit.stderr, /command\/environment/)
    assert.equal(gitOk(repo, ['config', '--local', '--get', 'core.hooksPath']).trim(), '.custom-before-env')
    assert.equal(gitOk(repo, ['config', '--worktree', '--get', 'core.hooksPath']).trim(), '.custom-worktree-before-env')
  }

  // Command-scope env override equal to ".githooks" must still fail closed without mutating
  // unset --local config (preventing silent bypass of custom global/system core.hooksPath).
  gitOk(repo, ['config', '--worktree', '--unset-all', 'core.hooksPath'])
  gitOk(repo, ['config', '--local', '--unset-all', 'core.hooksPath'])
  const envOverrideDotGithooks = {
    ...envWithGlobal,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: '.githooks',
  }
  for (const setupArgs of [['scripts/setup-hooks.mjs'], ['scripts/setup-hooks.mjs', '--force']]) {
    const failDotGithooksEnv = spawnSync(process.execPath, setupArgs, {
      cwd: repo,
      encoding: 'utf8',
      env: envOverrideDotGithooks,
    })
    assert.notEqual(failDotGithooksEnv.status, 0, `setup-hooks ${setupArgs.join(' ')} must fail closed when command/env override equals .githooks`)
    assert.match(failDotGithooksEnv.stderr, /command\/environment/)
    assert.notEqual(runGit(repo, ['config', '--local', '--get', 'core.hooksPath']).status, 0, 'command/env override equal to .githooks must not mutate unset --local')
  }
  gitOk(repo, ['config', '--local', 'core.hooksPath', '.custom-before-env'])
  gitOk(repo, ['config', '--worktree', 'core.hooksPath', '.custom-worktree-before-env'])

  // Duplicate --worktree and --local core.hooksPath entries: --force must use --replace-all
  // rather than failing with Git exit status 5 ("cannot overwrite multiple values").
  gitOk(repo, ['config', '--worktree', '--add', 'core.hooksPath', '.dup-worktree-2'])
  const forceDupWorktree = spawnSync(process.execPath, ['scripts/setup-hooks.mjs', '--force'], {
    cwd: repo,
    encoding: 'utf8',
    env: gitEnv(),
  })
  assert.equal(forceDupWorktree.status, 0, `setup-hooks --force on duplicate worktree entries failed: ${forceDupWorktree.stderr}\n${forceDupWorktree.stdout}`)
  assert.deepEqual(
    gitOk(repo, ['config', '--worktree', '--get-all', 'core.hooksPath']).trim().split(/\r?\n/),
    ['.githooks'],
  )

  gitOk(repo, ['config', '--worktree', '--unset-all', 'core.hooksPath'])
  gitOk(repo, ['config', '--local', '--add', 'core.hooksPath', '.dup-local-2'])
  const forceDupLocal = spawnSync(process.execPath, ['scripts/setup-hooks.mjs', '--force'], {
    cwd: repo,
    encoding: 'utf8',
    env: gitEnv(),
  })
  assert.equal(forceDupLocal.status, 0, `setup-hooks --force on duplicate local entries failed: ${forceDupLocal.stderr}\n${forceDupLocal.stdout}`)
  assert.deepEqual(
    gitOk(repo, ['config', '--local', '--get-all', 'core.hooksPath']).trim().split(/\r?\n/),
    ['.githooks'],
  )
})

test('check-format full-tree mode skips tracked Git 120000 symlinks under core.symlinks=false', () => {
  const repo = createHookTestRepo()
  gitOk(repo, ['config', 'core.symlinks', 'false'])
  const blobSha = gitOk(repo, ['hash-object', '-w', '--stdin'], 'README.md').trim()
  gitOk(repo, ['update-index', '--add', '--cacheinfo', `120000,${blobSha},link-stub.txt`])
  // Simulate Windows core.symlinks=false checkout: a regular file containing the target path with no final newline.
  writeFileSync(join(repo, 'link-stub.txt'), 'README.md', 'utf8')
  gitOk(repo, ['commit', '--no-verify', '-m', 'add tracked symlink'])

  const res = spawnSync(process.execPath, ['scripts/check-format.mjs'], {
    cwd: repo,
    encoding: 'utf8',
    env: gitEnv(),
  })
  assert.equal(res.status, 0, `full-tree check-format must skip 120000 symlinks even under core.symlinks=false: ${res.stderr}\n${res.stdout}`)
})

test('getStagedEntries resists color/ext-diff config and parseStagedRawDiff fails closed on unexpected records', () => {
  assert.throws(
    () => parseStagedRawDiff('\x1b[32m:000000 100644 0000000 abcdef1 A\0a.txt\0'),
    /unexpected git diff --raw record/,
  )
  assert.throws(
    () => parseStagedRawDiff(':000000 100644\0a.txt\0'),
    /malformed git diff --raw header/,
  )
  assert.throws(
    () => parseStagedRawDiff(':000000 100644 0000000 abcdef1 A\0'),
    /missing path/,
  )

  const repo = createHookTestRepo()
  gitOk(repo, ['config', 'color.ui', 'always'])
  gitOk(repo, ['config', 'color.diff', 'always'])
  gitOk(repo, ['config', 'diff.external', '/nonexistent/ext-diff'])
  gitOk(repo, ['config', 'core.abbrev', '4'])
  writeFileSync(join(repo, 'staged-color.js'), 'export const x = 1\n', 'utf8')
  gitOk(repo, ['add', 'staged-color.js'])

  const entries = getStagedEntries(repo)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].path, 'staged-color.js')
  assert.ok(entries[0].sha.length >= 40, `expected full blob OID, got ${entries[0].sha}`)
})

test('pre-commit exports staged files with LF under core.autocrlf=true for end-of-line scan anchors', () => {
  const repo = createHookTestRepo()
  gitOk(repo, ['config', 'core.autocrlf', 'true'])
  writeFileSync(join(repo, '.scan-extra'), 'LOCAL_ANCHOR_SECRET$\n', 'utf8')
  writeFileSync(join(repo, 'anchored.txt'), 'token = LOCAL_ANCHOR_SECRET\n', 'utf8')
  gitOk(repo, ['add', 'anchored.txt'])

  const res = runGit(repo, ['commit', '-m', 'anchored secret under autocrlf'])
  assert.notEqual(res.status, 0, `pre-commit must block anchored .scan-extra match under core.autocrlf=true: ${res.stdout}\n${res.stderr}`)
  assert.match(res.stdout + res.stderr, /extra-pattern/)
  gitOk(repo, ['reset', 'HEAD', 'anchored.txt'])

  // *.cmd with .gitattributes eol=crlf still exports CRLF during checkout-index; scan.mjs
  // must strip trailing CR per line so $-anchored extra patterns still match.
  writeFileSync(join(repo, '.gitattributes'), '*.cmd text eol=crlf\n', 'utf8')
  writeFileSync(join(repo, 'anchored.cmd'), '@echo off\r\necho LOCAL_ANCHOR_SECRET\r\n', 'utf8')
  gitOk(repo, ['add', '.gitattributes', 'anchored.cmd'])
  const cmdRes = runGit(repo, ['commit', '-m', 'anchored secret in eol=crlf cmd'])
  assert.notEqual(cmdRes.status, 0, `pre-commit must block anchored .scan-extra match in eol=crlf .cmd file: ${cmdRes.stdout}\n${cmdRes.stderr}`)
  assert.match(cmdRes.stdout + cmdRes.stderr, /extra-pattern/)
})

test('check.sh, pre-commit, and test.yml include format, build-link, trap, and scan checks', () => {
  const preCommit = readFileSync(REAL_PRE_COMMIT, 'utf8')
  assert.match(preCommit, /trap 'rm -rf "\$WORK"' EXIT/)
  assert.match(preCommit, /trap 'rm -rf "\$WORK"; exit 130' INT/)
  assert.match(preCommit, /trap 'rm -rf "\$WORK"; exit 143' TERM/)
  assert.match(preCommit, /--no-color --no-ext-diff --no-textconv/)
  assert.match(preCommit, /git -c core\.autocrlf=false checkout-index/)

  const checkSh = readFileSync(join(REPO, 'ds-bot', 'dev', 'check.sh'), 'utf8')
  assert.match(checkSh, /node scripts\/build-link\.mjs --check/)
  assert.match(checkSh, /scripts\/scan\.mjs/)
  assert.match(checkSh, /step_scan\(\)\s*\{[\s\S]*?scripts\/check-format\.mjs/)
  assert.match(checkSh, /step_scan\(\)\s*\{[\s\S]*?trap 'rm -rf "\$tmp"' EXIT/)
  assert.match(checkSh, /step_scan\(\)\s*\{[\s\S]*?trap 'rm -rf "\$tmp"; exit 130' INT/)
  assert.match(checkSh, /step_scan\(\)\s*\{[\s\S]*?trap 'rm -rf "\$tmp"; exit 143' TERM/)

  const testYml = readFileSync(join(REPO, '.github', 'workflows', 'test.yml'), 'utf8')
  assert.match(testYml, /name:\s*Check formatting\s*\n\s*if:\s*github\.event_name != 'workflow_dispatch' \|\| inputs\.ref == '' \|\| hashFiles\('scripts\/check-format\.mjs'\) != ''\s*\n\s*run:\s*node scripts\/check-format\.mjs/)
  assert.match(testYml, /name:\s*Leak scan/)
  assert.match(testYml, /result:\s*\n\s*name:.*Test result/)
})
