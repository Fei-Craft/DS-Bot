import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeFileLinks } from '../src/client/text.js'

test('rewrites Windows drive-letter backslash destinations so dot directories survive CommonMark', () => {
  const input = 'See [报告.md](C:\\work\\demo\\.dsh\\bot\\workspace\\报告.md) and [log](d:\\.config\\out.txt#L12).'
  assert.equal(
    normalizeFileLinks(input),
    'See [报告.md](C:/work/demo/.dsh/bot/workspace/报告.md) and [log](d:/.config/out.txt#L12).',
  )
})

test('supports angle-bracketed destinations with spaces and balanced parentheses', () => {
  assert.equal(
    normalizeFileLinks('[a](<C:\\work\\My Folder\\.dsh\\bot\\r.md>)'),
    '[a](<C:/work/My Folder/.dsh/bot/r.md>)',
  )
  assert.equal(
    normalizeFileLinks('[b](C:\\work\\foo(1)\\.dsh\\bar.md)'),
    '[b](C:/work/foo(1)/.dsh/bar.md)',
  )
})

test('supports CommonMark newline between ]( and destination, and leaves link title untouched', () => {
  assert.equal(
    normalizeFileLinks('[r](\nC:\\work\\.dsh\\r.md)'),
    '[r](\nC:/work/.dsh/r.md)',
  )
  assert.equal(
    normalizeFileLinks('[r](\r\n  C:\\work\\.dsh\\r.md "Use [x](C:\\work\\x.md)")'),
    '[r](\r\n  C:/work/.dsh/r.md "Use [x](C:\\work\\x.md)")',
  )
})

test('preserves valid Markdown escapes in already-forward-slash C:/ destinations', () => {
  const input = '[report](C:/docs/report\\[final\\].md)'
  assert.equal(normalizeFileLinks(input), input)
})

test('leaves UNC paths, URLs, and relative paths untouched', () => {
  const input = '[unc](\\\\server\\share\\.dsh\\a.md) [web](https://example.com/a\\b) [rel](.dsh\\a.md)'
  assert.equal(normalizeFileLinks(input), input)
})

test('a message showing the path in code and in a title only rewrites the real destination', () => {
  // The three shapes a reviewer asked about, in one message: inline code, a
  // fenced block, and a link title. Only the destination may change.
  const input = [
    'Try `[r](C:\\work\\.dsh\\r.md)` in a shell:',
    '',
    '```md',
    '[r](C:\\work\\.dsh\\r.md)',
    '```',
    '',
    'Write it as [r](C:/work/r.md "copied from C:\\work\\r.md").',
  ].join('\n')
  const expected = [
    'Try `[r](C:\\work\\.dsh\\r.md)` in a shell:',
    '',
    '```md',
    '[r](C:\\work\\.dsh\\r.md)',
    '```',
    '',
    'Write it as [r](C:/work/r.md "copied from C:\\work\\r.md").',
  ].join('\n')
  assert.equal(normalizeFileLinks(input), expected)
})

// Mirrors DSH ui-primitives/src/client/markdown/file-link.ts so CI checks the
// contract without depending on a sibling checkout path.
function dshIsExplicitFilePath(value) {
  return /^(?:[\\/]|\.{1,2}[\\/]|[a-z]:[\\/])/i.test(value)
}
function dshParseFileLink(value) {
  const hash = value.indexOf('#')
  const destination = hash < 0 ? value : value.slice(0, hash)
  if (destination.includes('?')) return undefined
  let path
  try {
    path = decodeURIComponent(destination)
  } catch {
    return undefined
  }
  if (path.length === 0 || [...path].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)) return undefined
  if (!dshIsExplicitFilePath(path) && URL.canParse(path)) return undefined
  const suffix = hash < 0 ? /:(\d+)(?::\d+|-(\d+))?$/.exec(destination) : null
  if (suffix !== null) path = path.slice(0, -suffix[0].length)
  if (path.length === 0) return undefined
  const match = suffix ?? (hash < 0 ? null : /^L(\d+)(?:-L(\d+))?$/.exec(value.slice(hash + 1)))
  if (match === null) return { path }
  return { path, line: Number(match[1]) }
}
// Extract the Markdown link destination as a parser sees it (angle brackets stripped).
function linkDestinationOf(markdown) {
  const match = /\]\((?:<([^>]*)>|([^) \t]+))/.exec(markdown)
  assert.ok(match, `expected a Markdown link in ${markdown}`)
  return match[1] ?? match[2]
}

test('rewrites local file:// destinations to explicit POSIX and Windows paths', () => {
  assert.equal(
    normalizeFileLinks('[html](file:///root/.dsh/bot/workspace/pelican_bicycle.html) and [gif](file:///root/.dsh/bot/workspace/pelican_bicycle.gif)'),
    '[html](/root/.dsh/bot/workspace/pelican_bicycle.html) and [gif](/root/.dsh/bot/workspace/pelican_bicycle.gif)',
  )
  assert.equal(
    normalizeFileLinks('[doc](file://localhost/tmp/a%20b.md#L12-L20)'),
    '[doc](/tmp/a%20b.md#L12-L20)',
  )
  assert.equal(
    normalizeFileLinks('[unicode](file:///tmp/%E6%8A%A5%E5%91%8A-%23%E4%B8%80%3F.md)'),
    '[unicode](/tmp/%E6%8A%A5%E5%91%8A-%23%E4%B8%80%3F.md)',
  )
  assert.equal(
    normalizeFileLinks('[win](file:///C:/work/a.js:42) [enc](file:///C%3A/work/a.js) [range](file:///C:/work/a.js:10:2)'),
    '[win](C:/work/a.js:42) [enc](C:/work/a.js) [range](C:/work/a.js:10:2)',
  )
  assert.equal(
    normalizeFileLinks('[angle](<file:///tmp/a%20b.md#L10>) [upper](FILE://LOCALHOST/tmp/b.md)'),
    '[angle](</tmp/a%20b.md#L10>) [upper](/tmp/b.md)',
  )
  assert.equal(
    normalizeFileLinks('[t](file:///root/a.md#L7 "title file:///root/b.md")'),
    '[t](/root/a.md#L7 "title file:///root/b.md")',
  )
})

test('rewritten file:// links satisfy DSH parseFileLink without hitting the URL branch', () => {
  const cases = [
    ['[f](file:///root/.dsh/bot/workspace/pelican_bicycle.html)', { path: '/root/.dsh/bot/workspace/pelican_bicycle.html' }],
    ['[f](file://localhost/tmp/a%20b.md#L12-L20)', { path: '/tmp/a b.md', line: 12 }],
    ['[f](file:///tmp/%E4%B8%AD%23%E6%96%87%3F.md#L3)', { path: '/tmp/中#文?.md', line: 3 }],
    ['[f](file:///C:/work/a.js:42)', { path: 'C:/work/a.js', line: 42 }],
    ['[f](file:///C%3A/work/a.js:10:2)', { path: 'C:/work/a.js', line: 10 }],
  ]
  for (const [input, expected] of cases) {
    const dest = linkDestinationOf(normalizeFileLinks(input))
    assert.ok(dshIsExplicitFilePath(decodeURIComponent(dest.slice(0, dest.indexOf('#') < 0 ? dest.length : dest.indexOf('#')))), dest)
    assert.deepEqual(dshParseFileLink(dest), expected)
  }
})

test('leaves remote authorities, UNC, malformed escapes, controls, queries, and empty file:// paths untouched', () => {
  const untouched = [
    '[unc](file://fileserver/share/a.txt)',
    '[ip](file://192.168.1.1/share/a.txt)',
    '[dslash](file://localhost//server/share/a.txt)',
    '[esc](file:///tmp/%ZZ.md)',
    '[utf](file:///tmp/%FF.md)',
    '[null](file:///tmp/a%00b.md)',
    '[raw-ctrl](<file:///tmp/a\u0001b.md>)',
    '[del](file:///tmp/a%7Fb.md)',
    '[query](file:///tmp/a.md?download=1)',
    '[encoded-query-literal](file:///tmp/a.md?x#L2)',
    '[empty](file://localhost)',
    '[backslash](file:///C:\\work\\a.md)',
    '[enc-unc](file:///%5C%5Cserver/share/file.txt)',
    '[enc-unc-lower](file:///%5c%5cserver/share/file.txt)',
    '[enc-localhost-unc](file://localhost/%5C%5Cserver/share/a.txt)',
    '[enc-win-bs](file:///C:/dir%5Cfile.txt)',
    '[enc-win-bs-lower](file:///C:/dir%5cfile.txt)',
    '[enc-dslash](file:///%2Fserver/share/a.txt)',
    '[unclosed](file:///tmp/unclosed.md',
    '[http](https://example.com/a.md) [mailto](mailto:a@b.c)',
  ]
  for (const item of untouched) {
    assert.equal(normalizeFileLinks(item), item)
  }
})

test('leaves non-file:// URLs that merely contain a file:// substring untouched', () => {
  const untouched = [
    '[docs](https://example.com/file://foo)',
    '[pass](https://example.com/path/file:///etc/passwd)',
    '[frag](https://example.com/a#file://b)',
    '[custom](custom:/file:///etc/passwd)',
    '[xfile](xfile://tmp/secret.txt)',
    '[afile](afile://tmp/a.md)',
    '[upper](XFILE://tmp/a.md)',
    '[angle](<https://example.com/file:///tmp/a.md>)',
  ]
  for (const item of untouched) {
    assert.equal(normalizeFileLinks(item), item)
  }
  // Genuine file:// scheme at position 0 is still rewritten.
  assert.equal(normalizeFileLinks('[ok](file:///tmp/real.md)'), '[ok](/tmp/real.md)')
})

test('skips file:// inside inline code, fenced blocks, indented code, and link titles', () => {
  const input = [
    'Inline `[a](file:///tmp/a.md)` stays literal, [real](file:///tmp/real.md) changes.',
    '',
    '```',
    '[f](file:///tmp/f.md)',
    '```',
    '',
    '    [ind](file:///tmp/ind.md)',
    '',
    '[t](file:///tmp/t.md "see [x](file:///tmp/in-title.md)")',
  ].join('\n')
  const expected = [
    'Inline `[a](file:///tmp/a.md)` stays literal, [real](/tmp/real.md) changes.',
    '',
    '```',
    '[f](file:///tmp/f.md)',
    '```',
    '',
    '    [ind](file:///tmp/ind.md)',
    '',
    '[t](/tmp/t.md "see [x](file:///tmp/in-title.md)")',
  ].join('\n')
  assert.equal(normalizeFileLinks(input), expected)
})

test('leaves Markdown image file:// destinations untouched while rewriting file:// links', () => {
  assert.equal(
    normalizeFileLinks('![Local 2](file:///repo/sample%20image.png) and ![Live chart](file:///repo/live.png)'),
    '![Local 2](file:///repo/sample%20image.png) and ![Live chart](file:///repo/live.png)',
  )
  assert.equal(
    normalizeFileLinks('[open](file:///repo/a.md) ![img](file:///repo/b.png)'),
    '[open](/repo/a.md) ![img](file:///repo/b.png)',
  )
  // Windows backslash destinations still normalize for images (existing contract).
  assert.equal(
    normalizeFileLinks('![img](C:\\work\\a.png) ![posix](file:///C:/work/b.png)'),
    '![img](C:/work/a.png) ![posix](file:///C:/work/b.png)',
  )
})

test('detects image labels with nested brackets, escapes, code spans, and blank-line boundaries', () => {
  assert.equal(
    normalizeFileLinks('![a [nested] \\] tail](file:///repo/img.png)'),
    '![a [nested] \\] tail](file:///repo/img.png)',
  )
  assert.equal(
    normalizeFileLinks('![label with `]` and `![x](file:///in-code.png)` ticks](file:///repo/img.png)'),
    '![label with `]` and `![x](file:///in-code.png)` ticks](file:///repo/img.png)',
  )
  // Unclosed `![foo` cannot claim a label across a blank line.
  assert.equal(
    normalizeFileLinks('![unclosed\n\n[real](file:///repo/a.md)'),
    '![unclosed\n\n[real](/repo/a.md)',
  )
})

test('rewrites outer link of a linked image while preserving inner image file://', () => {
  assert.equal(
    normalizeFileLinks('[![alt](file:///repo/thumb.png)](file:///repo/full.html)'),
    '[![alt](file:///repo/thumb.png)](/repo/full.html)',
  )
  assert.equal(
    normalizeFileLinks('[![a [b]](<file:///repo/thumb.png>)](<file:///repo/full.html>)'),
    '[![a [b]](<file:///repo/thumb.png>)](</repo/full.html>)',
  )
  // Escaped bang: `\!` is literal punctuation, so `[label](...)` is still a link.
  assert.equal(
    normalizeFileLinks('\\![label](file:///repo/a.md) \\\\![real-img](file:///repo/b.md)'),
    '\\![label](/repo/a.md) \\\\![real-img](file:///repo/b.md)',
  )
})

test('isImageLabel ignores `[` inside inline code spans in link labels and image alt text', () => {
  // Link with a code-span label containing `![` is still a link, not an image.
  assert.equal(
    normalizeFileLinks('[`![`](file:///repo/a.md)'),
    '[`![`](/repo/a.md)',
  )
  assert.equal(
    normalizeFileLinks('[`a [` b`](file:///repo/a.md)'),
    '[`a [` b`](/repo/a.md)',
  )
  // Image whose alt code span contains `[` remains an image and keeps file://.
  assert.equal(
    normalizeFileLinks('![a `[` b](file:///repo/img.png)'),
    '![a `[` b](file:///repo/img.png)',
  )
  assert.equal(
    normalizeFileLinks('![`![` alt](file:///repo/img.png)'),
    '![`![` alt](file:///repo/img.png)',
  )
})

test('skips inline code spans, multi-backtick spans, fenced blocks (``` and ~~~), and indented code blocks', () => {
  const input = [
    'Inline `[a](C:\\work\\.dsh\\a.md)` and multi `` ``` [b](C:\\work\\.dsh\\b.md) `` plus [real](C:\\work\\.dsh\\real.md).',
    'Escaped ticks \\` [after-escaped](C:\\work\\.dsh\\esc.md) \\` stay active.',
    '```md',
    '[fence1](C:\\work\\.dsh\\f1.md)',
    '```',
    '~~~',
    '[fence2](C:\\work\\.dsh\\f2.md)',
    '~~~',
    '',
    '    [indented](C:\\work\\.dsh\\ind.md)',
    '',
    '[after](C:\\work\\.dsh\\after.md)',
  ].join('\n')

  const expected = [
    'Inline `[a](C:\\work\\.dsh\\a.md)` and multi `` ``` [b](C:\\work\\.dsh\\b.md) `` plus [real](C:/work/.dsh/real.md).',
    'Escaped ticks \\` [after-escaped](C:/work/.dsh/esc.md) \\` stay active.',
    '```md',
    '[fence1](C:\\work\\.dsh\\f1.md)',
    '```',
    '~~~',
    '[fence2](C:\\work\\.dsh\\f2.md)',
    '~~~',
    '',
    '    [indented](C:\\work\\.dsh\\ind.md)',
    '',
    '[after](C:/work/.dsh/after.md)',
  ].join('\n')

  assert.equal(normalizeFileLinks(input), expected)
})
