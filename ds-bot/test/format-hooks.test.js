import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkBuffer, shouldExclude } from '../../scripts/check-format.mjs'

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

function runGit(cwd, args) {
  return spawnSync('git', args, { cwd, encoding: 'utf8' })
}

function gitOk(cwd, args) {
  const res = runGit(cwd, args)
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}\n${res.stdout}`)
  return res.stdout
}

function copyLf(src, dest) {
  writeFileSync(dest, readFileSync(src, 'utf8').replaceAll('\r\n', '\n'))
}

function createHookTestRepo({ lintExit = 0, buildClientExit = 0, buildLinkExit = 0 } = {}) {
  const repo = tempDir('ds-bot-hooks-repo-')
  gitOk(repo, ['init'])
  gitOk(repo, ['config', 'user.name', 'Hook Test'])
  gitOk(repo, ['config', 'user.email', 'hook@example.test'])
  gitOk(repo, ['config', 'core.autocrlf', 'false'])

  mkdirSync(join(repo, 'scripts'), { recursive: true })
  mkdirSync(join(repo, '.githooks'), { recursive: true })
  mkdirSync(join(repo, 'ds-bot', 'scripts'), { recursive: true })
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

  writeFileSync(join(repo, 'ds-bot', 'scripts', 'lint.mjs'), `${lintExit ? "console.error('mock-lint-failed')\n" : ''}process.exit(${lintExit})\n`)
  writeFileSync(join(repo, 'ds-bot', 'scripts', 'build-client.mjs'), `${buildClientExit ? "console.error('mock-build-client-failed')\n" : ''}process.exit(${buildClientExit})\n`)
  writeFileSync(join(repo, 'ds-bot', 'scripts', 'build-link.mjs'), `${buildLinkExit ? "console.error('mock-build-link-failed')\n" : ''}process.exit(${buildLinkExit})\n`)
  writeFileSync(join(repo, 'link', 'src', 'index.ts'), 'export const ok = true\n')

  gitOk(repo, ['add', '.'])
  gitOk(repo, ['commit', '-m', 'initial'])

  const setup = spawnSync(process.execPath, ['scripts/setup-hooks.mjs'], { cwd: repo, encoding: 'utf8' })
  assert.equal(setup.status, 0, `setup-hooks.mjs failed: ${setup.stderr}\n${setup.stdout}`)
  assert.equal(gitOk(repo, ['config', '--get', 'core.hooksPath']).trim(), '.githooks')
  return repo
}

test('checkBuffer enforces .editorconfig rules and respects *.md exception', () => {
  assert.deepEqual(checkBuffer('src/ok.js', Buffer.from('const x = 1\n')), [])
  assert.deepEqual(checkBuffer('docs/note.md', Buffer.from('line with trailing spaces  \n')), [])
  assert.deepEqual(checkBuffer('docs/NOTE.MD', Buffer.from('line with trailing spaces  \n')), [])
  assert.deepEqual(checkBuffer('start.cmd', Buffer.from('@echo off\r\nexit /b 0\r\n')), [])
  assert.deepEqual(checkBuffer('START.CMD', Buffer.from('@echo off\r\nexit /b 0\r\n')), [])
  assert.deepEqual(checkBuffer('start.cmd', Buffer.from('@echo off\nexit /b 0\n')), [])
  assert.deepEqual(checkBuffer('bin/data', Buffer.from([0x00, 0x01, 0x02])), [])

  const bom = checkBuffer('src/bom.js', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('x\n')]))
  assert.ok(bom.some((v) => v.rule === 'charset'))

  const invalidUtf8 = checkBuffer('src/bad.txt', Buffer.from([0xff, 0xfe, 0x0a]))
  assert.ok(invalidUtf8.some((v) => v.rule === 'charset'))

  const crlf = checkBuffer('src/crlf.js', Buffer.from('const x = 1\r\n'))
  assert.ok(crlf.some((v) => v.rule === 'end_of_line'))

  const noNewline = checkBuffer('src/eof.js', Buffer.from('const x = 1'))
  assert.ok(noNewline.some((v) => v.rule === 'insert_final_newline'))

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
  assert.equal(shouldExclude('app/test/fixtures/cookies/cookies.crlf-bom.txt'), true)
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

test('pre-commit hook allows clean commits and blocks format, leak-scan, lint, and stale-bundle violations', () => {
  const repo = createHookTestRepo()

  // 1. Clean commit succeeds.
  writeFileSync(join(repo, 'clean.js'), 'export const a = 1\n')
  gitOk(repo, ['add', 'clean.js'])
  const cleanCommit = runGit(repo, ['commit', '-m', 'clean change'])
  assert.equal(cleanCommit.status, 0, `clean commit failed: ${cleanCommit.stderr}\n${cleanCommit.stdout}`)

  // 2. Trailing whitespace blocks commit (and --staged checks index, not working tree).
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

  // 5. Leak-scan violation blocks commit.
  writeFileSync(join(repo, 'leak.js'), `export const key = '${syntheticToken()}'\n`)
  gitOk(repo, ['add', 'leak.js'])
  const leakCommit = runGit(repo, ['commit', '-m', 'leak'])
  assert.notEqual(leakCommit.status, 0, 'commit with leak-scan finding must fail')
  assert.match(`${leakCommit.stdout}\n${leakCommit.stderr}`, /secret-github/)
  gitOk(repo, ['reset', 'HEAD', 'leak.js'])

  // 6. Lint failure blocks ds-bot/ commit.
  const lintFailRepo = createHookTestRepo({ lintExit: 1 })
  writeFileSync(join(lintFailRepo, 'ds-bot', 'change.js'), 'export const c = 1\n')
  gitOk(lintFailRepo, ['add', 'ds-bot/change.js'])
  const lintCommit = runGit(lintFailRepo, ['commit', '-m', 'lint fail'])
  assert.notEqual(lintCommit.status, 0, 'ds-bot commit with lint failure must fail')
  assert.match(`${lintCommit.stdout}\n${lintCommit.stderr}`, /mock-lint-failed/)

  // 7. Stale client bundle blocks ds-bot/ commit.
  const clientFailRepo = createHookTestRepo({ buildClientExit: 1 })
  writeFileSync(join(clientFailRepo, 'ds-bot', 'change.js'), 'export const c = 1\n')
  gitOk(clientFailRepo, ['add', 'ds-bot/change.js'])
  const clientCommit = runGit(clientFailRepo, ['commit', '-m', 'stale client'])
  assert.notEqual(clientCommit.status, 0, 'ds-bot commit with stale client bundle must fail')
  assert.match(`${clientCommit.stdout}\n${clientCommit.stderr}`, /mock-build-client-failed/)

  // 8. Stale link bundle blocks link/ commit.
  const linkFailRepo = createHookTestRepo({ buildLinkExit: 1 })
  writeFileSync(join(linkFailRepo, 'link', 'src', 'index.ts'), 'export const ok = false\n')
  gitOk(linkFailRepo, ['add', 'link/src/index.ts'])
  const linkCommit = runGit(linkFailRepo, ['commit', '-m', 'stale link'])
  assert.notEqual(linkCommit.status, 0, 'link commit with stale link.js must fail')
  assert.match(`${linkCommit.stdout}\n${linkCommit.stderr}`, /mock-build-link-failed/)

  // 9. Non-ASCII path: clean root commit succeeds, and ds-bot/ non-ASCII path still triggers ds-bot/ gate even with core.quotepath=true.
  writeFileSync(join(repo, '中文干净.js'), 'export const zhOk = 1\n')
  gitOk(repo, ['add', '中文干净.js'])
  const nonAsciiOkCommit = runGit(repo, ['commit', '-m', 'clean non-ascii path'])
  assert.equal(nonAsciiOkCommit.status, 0, `clean non-ASCII commit failed: ${nonAsciiOkCommit.stderr}\n${nonAsciiOkCommit.stdout}`)

  const nonAsciiRepo = createHookTestRepo({ lintExit: 1 })
  gitOk(nonAsciiRepo, ['config', 'core.quotepath', 'true'])
  writeFileSync(join(nonAsciiRepo, 'ds-bot', '中文文件.js'), 'export const zh = 1\n')
  gitOk(nonAsciiRepo, ['add', 'ds-bot/中文文件.js'])
  const nonAsciiCommit = runGit(nonAsciiRepo, ['commit', '-m', 'non-ascii path'])
  assert.notEqual(nonAsciiCommit.status, 0, 'non-ASCII ds-bot/ path must not bypass ds-bot/ lint gate')
  assert.match(`${nonAsciiCommit.stdout}\n${nonAsciiCommit.stderr}`, /mock-lint-failed/)

  // 10. Paths with spaces are checked by --staged and allowed when clean.
  writeFileSync(join(repo, 'space file.js'), 'export const sp = 1   \n')
  gitOk(repo, ['add', 'space file.js'])
  const spaceFailCommit = runGit(repo, ['commit', '-m', 'space path bad ws'])
  assert.notEqual(spaceFailCommit.status, 0, 'staged file with spaces and trailing whitespace must fail')
  assert.match(`${spaceFailCommit.stdout}\n${spaceFailCommit.stderr}`, /trim_trailing_whitespace/)
  writeFileSync(join(repo, 'space file.js'), 'export const sp = 1\n')
  gitOk(repo, ['add', 'space file.js'])
  const spaceOkCommit = runGit(repo, ['commit', '-m', 'space path clean'])
  assert.equal(spaceOkCommit.status, 0, `clean commit with spaces in path failed: ${spaceOkCommit.stderr}\n${spaceOkCommit.stdout}`)
})

test('check.sh and test.yml include format, build-link, and scan checks', () => {
  const checkSh = readFileSync(join(REPO, 'ds-bot', 'dev', 'check.sh'), 'utf8')
  assert.match(checkSh, /node scripts\/build-link\.mjs --check/)
  assert.match(checkSh, /scripts\/scan\.mjs/)

  const testYml = readFileSync(join(REPO, '.github', 'workflows', 'test.yml'), 'utf8')
  assert.match(testYml, /node scripts\/check-format\.mjs/)
  assert.match(testYml, /name:\s*Leak scan/)
  assert.match(testYml, /name:\s*Test result/)
})
