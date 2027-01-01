import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { test } from 'node:test'
import { createWorkspaceSearcher, isGitignored, parseGitignore } from '../src/host/workspace-search.js'

const withinRoot = (inner, outer) => inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep)

const makeWorkspace = (t, prefix = 'dsb-ws-globstar-') => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) })
  return realpathSync.native(dir)
}

const searchAll = async (searcher, opts) => {
  const entries = []
  let searchId = ''
  let result
  for (let guard = 0; guard < 500; guard += 1) {
    result = await searcher.search({ ...opts, searchId })
    entries.push(...result.entries)
    if (result.done) return { entries, result }
    searchId = result.searchId
  }
  assert.fail('search must terminate')
}

test('non-bounded ** and *** act as regular * and cannot cross /', () => {
  // src/**.ts: only matches direct children of src/ ending in .ts
  {
    const rules = parseGitignore('src/**.ts\n')
    assert.equal(isGitignored(rules, 'src/a.ts', false), true)
    assert.equal(isGitignored(rules, 'src/.ts', false), true)
    assert.equal(isGitignored(rules, 'src/a/b.ts', false), false)
    assert.equal(isGitignored(rules, 'src/a/b/c.ts', false), false)
    assert.equal(isGitignored(rules, 'other/src/a.ts', false), false)
  }

  // a**b: unanchored single-segment pattern (must not match across /)
  {
    const rules = parseGitignore('a**b\n')
    assert.equal(isGitignored(rules, 'ab', false), true)
    assert.equal(isGitignored(rules, 'axb', false), true)
    assert.equal(isGitignored(rules, 'sub/ab', false), true)
    assert.equal(isGitignored(rules, 'sub/axb', false), true)
    assert.equal(isGitignored(rules, 'a/b', false), false)
    assert.equal(isGitignored(rules, 'a/x/b', false), false)
    assert.equal(isGitignored(rules, 'sub/a/b', false), false)
  }

  // a/**b: anchored, ** adjacent to b on the right
  {
    const rules = parseGitignore('a/**b\n')
    assert.equal(isGitignored(rules, 'a/b', false), true)
    assert.equal(isGitignored(rules, 'a/xb', false), true)
    assert.equal(isGitignored(rules, 'a/x/b', false), false)
    assert.equal(isGitignored(rules, 'a/x/yb', false), false)
    assert.equal(isGitignored(rules, 'sub/a/b', false), false)
  }

  // a**/b: anchored, ** adjacent to a on the left.
  // Follows gitignore(5) and git wildmatch.c (non-bounded ** cannot cross /);
  // we intentionally do not replicate git dir.c's nowildcardlen prefix-slicing quirk.
  {
    const rules = parseGitignore('a**/b\n')
    assert.equal(isGitignored(rules, 'a/b', false), true)
    assert.equal(isGitignored(rules, 'ax/b', false), true)
    assert.equal(isGitignored(rules, 'a/x/b', false), false)
    assert.equal(isGitignored(rules, 'ax/y/b', false), false)
    assert.equal(isGitignored(rules, 'a/x/y/b', false), false)
    assert.equal(isGitignored(rules, 'sub/a/b', false), false)
  }

  // **foo vs /**foo
  {
    const unanchored = parseGitignore('**foo\n')
    assert.equal(isGitignored(unanchored, 'foo', false), true)
    assert.equal(isGitignored(unanchored, 'barfoo', false), true)
    assert.equal(isGitignored(unanchored, 'a/foo', false), true)
    assert.equal(isGitignored(unanchored, 'a/barfoo', false), true)

    const anchored = parseGitignore('/**foo\n')
    assert.equal(isGitignored(anchored, 'foo', false), true)
    assert.equal(isGitignored(anchored, 'barfoo', false), true)
    assert.equal(isGitignored(anchored, 'a/foo', false), false)
    assert.equal(isGitignored(anchored, 'a/barfoo', false), false)
  }

  // foo** and /foo** (with negated parent dir to verify direct matching does not cross /)
  {
    const unanchored = parseGitignore('foo**\n!foo/\n')
    assert.equal(isGitignored(unanchored, 'foo', false), true)
    assert.equal(isGitignored(unanchored, 'foobar', false), true)
    assert.equal(isGitignored(unanchored, 'a/foo', false), true)
    assert.equal(isGitignored(unanchored, 'a/foobar', false), true)
    assert.equal(isGitignored(unanchored, 'foo/bar', false), false)

    const anchored = parseGitignore('/foo**\n!/foo/\n')
    assert.equal(isGitignored(anchored, 'foo', false), true)
    assert.equal(isGitignored(anchored, 'foobar', false), true)
    assert.equal(isGitignored(anchored, 'a/foo', false), false)
    assert.equal(isGitignored(anchored, 'foo/bar', false), false)
  }

  // Non-bounded *** (3+ consecutive asterisks adjacent to non-/)
  {
    const rules = parseGitignore('src/***.ts\na/***b\n')
    assert.equal(isGitignored(rules, 'src/a.ts', false), true)
    assert.equal(isGitignored(rules, 'src/a/b.ts', false), false)
    assert.equal(isGitignored(rules, 'a/b', false), true)
    assert.equal(isGitignored(rules, 'a/xb', false), true)
    assert.equal(isGitignored(rules, 'a/x/b', false), false)
  }

  // Escaped asterisks next to unescaped * must not form globstar
  {
    const rules = parseGitignore('a/\\**/b\na/\\***/b\na/**\\*/b\n')
    assert.equal(isGitignored(rules, 'a/*/b', false), true)
    assert.equal(isGitignored(rules, 'a/*x/b', false), true)
    assert.equal(isGitignored(rules, 'a/x*/b', false), true)
    assert.equal(isGitignored(rules, 'a/b', false), false)
    assert.equal(isGitignored(rules, 'a/x/b', false), false)
    assert.equal(isGitignored(rules, 'a/*x/y/b', false), false)
    assert.equal(isGitignored(rules, 'a/x/y*/b', false), false)
  }
})

test('bounded ** and *** preserve cross-directory globstar, dirOnly, chaining, and negation semantics', () => {
  // Standard bounded ** patterns
  {
    const leading = parseGitignore('**/foo\n')
    assert.equal(isGitignored(leading, 'foo', false), true)
    assert.equal(isGitignored(leading, 'a/foo', false), true)
    assert.equal(isGitignored(leading, 'a/b/foo', false), true)
    assert.equal(isGitignored(leading, 'xfoo', false), false)

    const trailing = parseGitignore('foo/**\n')
    assert.equal(isGitignored(trailing, 'foo', true), false)
    assert.equal(isGitignored(trailing, 'foo/a', false), true)
    assert.equal(isGitignored(trailing, 'foo/a/b', false), true)

    const middle = parseGitignore('a/**/b\n')
    assert.equal(isGitignored(middle, 'a/b', false), true)
    assert.equal(isGitignored(middle, 'a/x/b', false), true)
    assert.equal(isGitignored(middle, 'a/x/y/b', false), true)
    assert.equal(isGitignored(middle, 'a/xb', false), false)

    const bare = parseGitignore('**\n')
    assert.equal(isGitignored(bare, 'a', false), true)
    assert.equal(isGitignored(bare, 'a/b/c', false), true)
  }

  // Bounded *** matches git wildmatch.c contract (stars >= 2 bounded by start/end or /)
  {
    const bareTriple = parseGitignore('***\n')
    assert.equal(isGitignored(bareTriple, 'a', false), true)
    assert.equal(isGitignored(bareTriple, 'a/b/c', false), true)

    const midTriple = parseGitignore('a/***/b\n')
    assert.equal(isGitignored(midTriple, 'a/b', false), true)
    assert.equal(isGitignored(midTriple, 'a/x/b', false), true)
    assert.equal(isGitignored(midTriple, 'a/x/y/b', false), true)
    assert.equal(isGitignored(midTriple, 'a/xb', false), false)

    const leadTriple = parseGitignore('***/foo\n')
    assert.equal(isGitignored(leadTriple, 'foo', false), true)
    assert.equal(isGitignored(leadTriple, 'a/b/foo', false), true)
    assert.equal(isGitignored(leadTriple, 'xfoo', false), false)

    const trailTriple = parseGitignore('foo/***\n')
    assert.equal(isGitignored(trailTriple, 'foo', true), false)
    assert.equal(isGitignored(trailTriple, 'foo/a', false), true)
    assert.equal(isGitignored(trailTriple, 'foo/a/b', false), true)
  }

  // Trailing slash (dirOnly) and chained globstar segments
  {
    const srcDirs = parseGitignore('src/**/\n')
    assert.equal(isGitignored(srcDirs, 'src', true), false)
    assert.equal(isGitignored(srcDirs, 'src/file.ts', false), false)
    assert.equal(isGitignored(srcDirs, 'src/sub', true), true)
    assert.equal(isGitignored(srcDirs, 'src/sub/file.ts', false), true)

    const nonBoundedDir = parseGitignore('a**/\n')
    assert.equal(isGitignored(nonBoundedDir, 'a', true), true)
    assert.equal(isGitignored(nonBoundedDir, 'ax', true), true)
    assert.equal(isGitignored(nonBoundedDir, 'sub/ax', true), true)
    assert.equal(isGitignored(nonBoundedDir, 'afile', false), false)

    // Chained **/ followed by non-bounded **b / **.ts must not swallow the non-bounded segment
    const chainedNonBounded = parseGitignore('a/**/**.ts\nb/**/**b\nc/**/***/**/d\n')
    assert.equal(isGitignored(chainedNonBounded, 'a/x.ts', false), true)
    assert.equal(isGitignored(chainedNonBounded, 'a/sub/x.ts', false), true)
    assert.equal(isGitignored(chainedNonBounded, 'a/sub/deep/x.ts', false), true)
    assert.equal(isGitignored(chainedNonBounded, 'b/b', false), true)
    assert.equal(isGitignored(chainedNonBounded, 'b/xb', false), true)
    assert.equal(isGitignored(chainedNonBounded, 'b/x/yb', false), true)
    assert.equal(isGitignored(chainedNonBounded, 'c/d', false), true)
    assert.equal(isGitignored(chainedNonBounded, 'c/x/y/d', false), true)
  }

  // Negation rules combining bounded and non-bounded **
  {
    const rules = parseGitignore('src/**\n!src/**.ts\n')
    assert.equal(isGitignored(rules, 'src/top.ts', false), false)
    assert.equal(isGitignored(rules, 'src/top.js', false), true)
    assert.equal(isGitignored(rules, 'src/sub/deep.ts', false), true)

    const rules2 = parseGitignore('src/**.ts\n!src/keep.ts\na**b\n!axb\n')
    assert.equal(isGitignored(rules2, 'src/drop.ts', false), true)
    assert.equal(isGitignored(rules2, 'src/keep.ts', false), false)
    assert.equal(isGitignored(rules2, 'src/sub/nested.ts', false), false)
    assert.equal(isGitignored(rules2, 'ab', false), true)
    assert.equal(isGitignored(rules2, 'axb', false), false)
    assert.equal(isGitignored(rules2, 'a/b', false), false)
    assert.equal(isGitignored(rules2, 'a/x/b', false), false)
  }
})

test('differential matrix matches real git check-ignore across bounded, non-bounded, ***, and negation patterns', (t) => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
  } catch {
    t.skip('git binary unavailable in environment')
    return
  }

  const matrix = [
    {
      name: 'non-bounded src/**.ts',
      gitignore: 'src/**.ts\n',
      entries: [
        ['src/a.ts', 'file'],
        ['src/a/b.ts', 'file'],
        ['src/a/b/c.ts', 'file'],
        ['other/src/a.ts', 'file'],
      ],
    },
    {
      name: 'non-bounded a**b',
      gitignore: 'a**b\n',
      entries: [
        ['ab', 'file'],
        ['axb', 'file'],
        ['a/b', 'file'],
        ['a/x/b', 'file'],
        ['sub/ab', 'file'],
        ['sub/a/b', 'file'],
      ],
    },
    {
      name: 'non-bounded a/**b and a/**b/c',
      gitignore: 'a/**b\np/**q/r\n',
      entries: [
        ['a/b', 'file'],
        ['a/xb', 'file'],
        ['a/x/b', 'file'],
        ['a/x/yb', 'file'],
        ['p/q/r', 'file'],
        ['p/xq/r', 'file'],
        ['p/x/q/r', 'file'],
      ],
    },
    {
      name: 'non-bounded wildcard-prefixed a/*/x**/b, a/?**/b, a/[x]**/b',
      gitignore: 'a/*/x**/b\nc/?**/d\ne/[x]**/f\n',
      entries: [
        ['a/z/x/b', 'file'],
        ['a/z/xy/b', 'file'],
        ['a/z/x/y/b', 'file'],
        ['c/x/d', 'file'],
        ['c/xy/d', 'file'],
        ['c/x/y/d', 'file'],
        ['e/x/f', 'file'],
        ['e/xy/f', 'file'],
        ['e/x/y/f', 'file'],
      ],
    },
    {
      name: 'non-bounded /**foo and **foo',
      gitignore: '/**foo\n**bar\n',
      entries: [
        ['foo', 'file'],
        ['xfoo', 'file'],
        ['sub/foo', 'file'],
        ['sub/xfoo', 'file'],
        ['bar', 'file'],
        ['xbar', 'file'],
        ['sub/bar', 'file'],
        ['sub/xbar', 'file'],
      ],
    },
    {
      name: 'bounded and non-bounded *** (3+ stars)',
      gitignore: 'a/***/b\n***/leaf.txt\nfoo/***\nsrc/***.ts\np/***q\n',
      entries: [
        ['a/b', 'file'],
        ['a/x/b', 'file'],
        ['a/x/y/b', 'file'],
        ['a/xb', 'file'],
        ['leaf.txt', 'file'],
        ['x/y/leaf.txt', 'file'],
        ['xleaf.txt', 'file'],
        ['foo', 'dir'],
        ['foo/one.txt', 'file'],
        ['foo/sub/two.txt', 'file'],
        ['src/top.ts', 'file'],
        ['src/sub/deep.ts', 'file'],
        ['p/q', 'file'],
        ['p/xq', 'file'],
        ['p/x/q', 'file'],
      ],
    },
    {
      name: 'bounded ** + dirOnly + chained **/ segments',
      gitignore: '**/hit.txt\ndist/**\nsrc/**/\na**/\nx/**/**/y\nz/**/**.ts\n',
      entries: [
        ['hit.txt', 'file'],
        ['deep/nested/hit.txt', 'file'],
        ['xhit.txt', 'file'],
        ['dist', 'dir'],
        ['dist/out.js', 'file'],
        ['dist/sub/out.js', 'file'],
        ['src', 'dir'],
        ['src/top.txt', 'file'],
        ['src/sub', 'dir'],
        ['src/sub/file.txt', 'file'],
        ['a', 'dir'],
        ['a/f.txt', 'file'],
        ['ax', 'dir'],
        ['sub/ax', 'dir'],
        ['afile', 'file'],
        ['x/y', 'file'],
        ['x/m/n/y', 'file'],
        ['z/a.ts', 'file'],
        ['z/m/n/a.ts', 'file'],
      ],
    },
    {
      name: 'escaped stars with adjacent *',
      gitignore: 'a/\\**/b\nc/\\***/d\ne/**\\*/f\n',
      entries: [
        ['a/*/b', 'file'],
        ['a/*x/b', 'file'],
        ['a/x/b', 'file'],
        ['a/*x/y/b', 'file'],
        ['c/*/d', 'file'],
        ['c/*x/d', 'file'],
        ['c/*x/y/d', 'file'],
        ['e/*/f', 'file'],
        ['e/x*/f', 'file'],
        ['e/x/y*/f', 'file'],
      ],
    },
    {
      name: 'negation with bounded and non-bounded **',
      gitignore: 'src/**\n!src/**.ts\nlogs/**.log\n!logs/keep.log\n',
      entries: [
        ['src/top.ts', 'file'],
        ['src/top.js', 'file'],
        ['src/sub/deep.ts', 'file'],
        ['logs/drop.log', 'file'],
        ['logs/keep.log', 'file'],
        ['logs/sub/deep.log', 'file'],
      ],
    },
  ]

  for (const tc of matrix) {
    const repo = makeWorkspace(t, 'dsb-ws-diff-')
    execFileSync('git', ['init', '-q'], { cwd: repo })
    writeFileSync(join(repo, '.gitignore'), tc.gitignore)

    for (const [rel, kind] of tc.entries) {
      // Windows NTFS rejects wildcard/reserved filename characters such as `*`.
      // `git check-ignore --no-index --stdin -z` still evaluates rule matching
      // against literal paths in memory without requiring the file on disk.
      if (process.platform === 'win32' && kind === 'file' && /[*?"<>|]/.test(rel)) continue
      const full = join(repo, rel)
      if (kind === 'dir') {
        mkdirSync(full, { recursive: true })
      } else {
        mkdirSync(join(full, '..'), { recursive: true })
        writeFileSync(full, 'x\n')
      }
    }

    const rules = parseGitignore(tc.gitignore, '')
    for (const [rel, kind] of tc.entries) {
      let gitIgnored = false
      try {
        // Feed paths via NUL-delimited stdin so Git for Windows never applies
        // MSYS2/MinGW argv wildcard expansion to literal `*` test entries.
        execFileSync('git', ['check-ignore', '-q', '--no-index', '--stdin', '-z'], {
          cwd: repo,
          input: `${rel}\0`,
          stdio: ['pipe', 'ignore', 'ignore'],
        })
        gitIgnored = true
      } catch (err) {
        assert.equal(err.status, 1, `${tc.name}: unexpected git check-ignore exit code for ${rel}`)
      }
      const ours = isGitignored(rules, rel, kind === 'dir')
      assert.equal(ours, gitIgnored, `${tc.name}: mismatch on ${rel} (${kind})`)
    }
  }
})

test('workspace-search does not hide non-ignored files when .gitignore uses non-bounded **', async (t) => {
  const root = makeWorkspace(t, 'dsb-ws-e2e-')
  writeFileSync(
    join(root, '.gitignore'),
    [
      'src/**.ts',
      'a**b',
      'pkg/**.tmp',
      '**/generated/**',
      'build/**/',
    ].join('\n') + '\n',
  )

  const files = [
    'src/top.ts',              // ignored by src/**.ts
    'src/nested/keep.ts',      // NOT ignored (non-bounded ** must not cross /)
    'src/nested/deep/keep.ts', // NOT ignored
    'ab',                      // ignored by a**b
    'axb',                     // ignored by a**b
    'a/b',                     // NOT ignored
    'a/x/b',                   // NOT ignored
    'pkg/root.tmp',            // ignored by pkg/**.tmp
    'pkg/sub/keep.tmp',        // NOT ignored
    'app/generated/skip.ts',   // ignored by **/generated/**
    'build/top.txt',           // NOT ignored (build/**/ only matches subdirs under build/)
    'build/out/drop.txt',      // ignored (parent dir build/out matched by build/**/)
  ]
  for (const rel of files) {
    const full = join(root, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, 'content\n')
  }

  const searcher = createWorkspaceSearcher({
    withinRoot,
    isProtectedData: async () => false,
  })
  t.after(() => searcher.dispose())

  const { entries } = await searchAll(searcher, { realRoot: root, query: 'keep', batchMs: 500 })
  assert.deepEqual(
    entries.map(e => e.path).sort(),
    ['pkg/sub/keep.tmp', 'src/nested/deep/keep.ts', 'src/nested/keep.ts'],
  )

  const { entries: bEntries } = await searchAll(searcher, { realRoot: root, query: 'b', batchMs: 500 })
  const bFiles = bEntries.filter(e => e.kind === 'file').map(e => e.path).sort()
  assert.deepEqual(bFiles, ['a/b', 'a/x/b', 'build/top.txt', 'pkg/sub/keep.tmp'])

  const { entries: tsEntries } = await searchAll(searcher, { realRoot: root, query: '.ts', batchMs: 500 })
  assert.deepEqual(
    tsEntries.map(e => e.path).sort(),
    ['src/nested/deep/keep.ts', 'src/nested/keep.ts'],
  )
})

test('pathological repeated non-bounded ** and chained **/***/ patterns remain linear time', () => {
  const evilNonBounded = `${'a**'.repeat(30)}b`
  const evilChained = `${'**/'.repeat(400)}${'***/'.repeat(400)}needle.txt`
  const rules = parseGitignore(`${evilNonBounded}\n${evilChained}\n`)

  const t0 = performance.now()
  assert.equal(isGitignored(rules, 'a'.repeat(120), false), false)
  assert.equal(isGitignored(rules, `dir/${'a'.repeat(120)}`, false), false)
  assert.equal(isGitignored(rules, `${'a'.repeat(30)}b`, false), true)
  assert.equal(isGitignored(rules, 'x/y/z/needle.txt', false), true)
  assert.equal(isGitignored(rules, 'x/y/z/other.txt', false), false)
  const elapsedMs = performance.now() - t0
  assert.ok(elapsedMs < 100, `pathological globstar patterns must evaluate in <100ms (took ${elapsedMs.toFixed(1)}ms)`)
})
