import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { cleanText, entryLine, install as installDiagnostics, reportMarkdown } from '../src/host/diagnostics.js'
import { sanitizeSocketDiagnosticText } from '../link.js'
import { BLOCKING_CODES, failureLine, install as installTurns, turnFailure } from '../src/host/turns.js'
import { errorCode } from '../src/host/channel.js'
import { SOURCE_KIND } from '../src/host/constants.js'

test('cleanText hides keys, tokens and the home folder', () => {
  const home = '/home/user'
  const text = 'key sk-abcdef123456 and Bearer abc.def.ghi.jkl at http://h:1/?token=XYZ123&x=1 in /home/user/.dsh/bot, "api_key": "zzzzzzzzz", saved VALUE1234'
  const out = cleanText(text, { home, redact: value => value.replaceAll('VALUE1234', '[secret:DEMO]') })
  assert.equal(out, 'key sk-[hidden] and Bearer [hidden] at http://h:1/?token=[hidden]&x=1 in ~/.dsh/bot, "api_key": "[hidden]", saved [secret:DEMO]')
  assert.equal(cleanText('C:\\Users\\Shared\\x and C:/Users/Shared/y', { home: 'C:\\Users\\Shared' }), '~\\x and ~/y')
  assert.ok(cleanText('x'.repeat(5000)).length < 2100)
})

test('cleanText hides standalone credentials it was never given', () => {
  // Synthetic shapes only, built from parts so no string looks like a real key.
  const made = (...parts) => parts.join('')
  const out = cleanText([
    made('ghp_', 'A1'.repeat(12)),
    made('github_pat_', 'B2'.repeat(12)),
    made('AKIA', '0'.repeat(16)),
    made('xoxb-', '1234', '-', 'abcd'.repeat(3)),
    made('AIza', 'C3'.repeat(12)),
    made('eyJ', 'hbGciOiJIUzI1NiJ9', '.', 'eyJzdWIiOiIxIn0', '.', 'dGVzdC1zaWduYXR1cmUtcGFydA'),
  ].join(' '), { home: '' })
  assert.equal(out, '[hidden] [hidden] [hidden] [hidden] [hidden] [hidden]')
})

test('cleanText hides URL userinfo, auth query values, and absolute paths outside home', () => {
  const out = cleanText('GET https://user:pass@example.com/a?auth=abc123&key=xyz789 /opt/private/x file:///var/secret C:\\Users\\Me\\secret', { home: '' })
  assert.equal(out.includes('user:pass'), false)
  assert.equal(out.includes('abc123'), false)
  assert.equal(out.includes('xyz789'), false)
  assert.equal(out.includes('/opt/private'), false)
  assert.equal(out.includes('/var/secret'), false)
  assert.equal(out.includes('C:\\Users\\Me'), false)
  assert.match(out, /https:\/\/\[hidden\]@example\.com\/a\?auth=\[hidden\]&key=\[hidden\]/)
})

// `stop()` runs the cleanups, as the plugin's stop does.
function host(home, extra = {}) {
  const warnings = []
  const cleanups = []
  const effect = (execute) => {
    const cleanup = execute()
    if (typeof cleanup === 'function') cleanups.push(cleanup)
  }
  const rt = {
    ctx: { logger: { warn: (...args) => warnings.push(args) }, effect },
    home,
    config: {},
    state: { bots: { a: { id: 'a', name: 'Chief', model: 'deepseek/deepseek-chat' } }, mainBotIds: ['a'], rooms: {} },
    readOnly: () => undefined,
    ...extra,
  }
  installDiagnostics(rt)
  rt.stop = () => Promise.all(cleanups.map(cleanup => cleanup()))
  return rt
}

test('warnings are kept, cleaned, written to the log, and read back after a restart', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const error = Object.assign(new Error(`cannot open ${homedir()}/x with sk-abcdefghij`), { code: 'EACCES' })
  const quiet = t.mock.method(console, 'error', () => {})
  const rt = host(home)
  rt.warn('ds-bot: state write failed: %s', error)
  rt.noteFailure({ source: 'turn', text: 'Rate limited', code: 'RATE_LIMIT', status: 429, bot: 'Chief', where: 'own chat' })
  const [first, second] = await rt.diagnostics.entries()
  assert.equal(first.level, 'warn')
  assert.equal(first.code, 'EACCES')
  assert.equal(first.text, 'state write failed: cannot open ~/x with sk-[hidden]')
  assert.match(first.stack, /^at TestContext/)
  assert.equal(second.code, 'RATE_LIMIT')

  const report = await rt.diagnostics.report({ client: { surface: 'Web', language: 'zh-CN', userAgent: 'Test/1' }, clientErrors: [{ time: 1, text: 'state: HTTP 502' }] })
  assert.equal(report.issuesUrl, 'https://github.com/Fei-Craft/DS-Bot/issues/new')
  assert.match(report.markdown, /\| DS Bot \| \d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)? \|/)
  assert.match(report.markdown, /\| Surface \| Web \|/)
  assert.match(report.markdown, /\| Models \| deepseek\/deepseek-chat \|/)
  assert.match(report.markdown, /WARN host \[EACCES\] state write failed/)
  assert.match(report.markdown, /ERROR turn \(Chief · own chat\) \[RATE_LIMIT 429\] Rate limited/)
  assert.match(report.markdown, /ERROR browser state: HTTP 502/)
  assert.doesNotMatch(report.markdown, /sk-abc|\/home\//)
  assert.equal(report.entries[0].code, 'RATE_LIMIT', 'newest first')

  // Written as JSON lines; a new host reads them back.
  await rt.stop()
  assert.equal(readFileSync(join(home, 'logs', 'diagnostics.jsonl'), 'utf8').trim().split('\n').length, 2)
  const again = host(home)
  assert.deepEqual((await again.diagnostics.entries()).map(entry => entry.code), ['EACCES', 'RATE_LIMIT'])
  assert.match(await again.diagnostics.logText(), /\n {4}at TestContext/)
  await again.diagnostics.clear()
  assert.deepEqual(await again.diagnostics.entries(), [])
  assert.deepEqual(await host(home).diagnostics.entries(), [])
  quiet.mock.restore()
})

test('reports hide private Bot and group names, custom provider ids, and workspace paths', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-private-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(console, 'error', () => {})
  const rt = host(home, {
    config: { workspace: '/team/confidential-workspace' },
    state: {
      bots: {
        a: { id: 'a', name: 'Chief', model: 'deepseek/deepseek-chat' },
        priv: { id: 'priv', name: 'PrivateDiary', private: true, model: 'my-corp-gateway/internal-model', workDir: '/private/diary-work' },
      },
      mainBotIds: ['a'],
      rooms: {
        r1: { id: 'r1', name: 'Secret Council', members: ['a', 'priv'] },
      },
    },
  })
  rt.noteFailure({
    source: 'turn',
    text: 'PrivateDiary failed in Secret Council at /private/diary-work/x and /team/confidential-workspace/y with https://user:pass@example.com/?auth=abc123',
    bot: 'PrivateDiary',
    where: 'group "Secret Council"',
  })
  const report = await rt.diagnostics.report()
  for (const hidden of ['PrivateDiary', 'Secret Council', 'my-corp-gateway', 'internal-model', '/private/diary-work', '/team/confidential-workspace', 'user:pass', 'abc123']) {
    assert.equal(report.markdown.includes(hidden), false, hidden)
  }
  assert.match(report.markdown, /\[private Bot\]/)
  assert.match(report.markdown, /\[private group\]/)
  assert.match(report.markdown, /\| Models \| deepseek\/deepseek-chat, custom\/\[hidden\] \|/)
  await rt.stop()
})

test('cleanText preserves routes, commands and safe URLs while scrubbing real paths and secret query keys', () => {
  const out = cleanText([
    'POST /api/bot GET /v1/collect /compact cmd /c',
    'https://api.example.com?email=alice@example.com#alice@example.com',
    '/opt/private/x /foo/bar /api/internal /v2/items',
    'at run (/Users/Shared/repo/node_modules/@deepseek-ai/dsh-llm/src/a.js:12:3)',
    'https://x.test/cb?refresh_token=abc123&id_token=def456&session_token=ghi789&client_secret=jkl012&api-key=mno345&x-api-key=pqr678&sig=stu901&signature=vwx234&x-amz-signature=yza567&x-amz-security-token=bcd890&x-amz-credential=efg123&jwt=hij456',
  ].join('\n'), { home: '' })
  assert.match(out, /POST \/api\/bot/)
  assert.match(out, /GET \/v1\/collect/)
  assert.match(out, /\/compact cmd \/c/)
  assert.match(out, /https:\/\/api\.example\.com\?email=alice@example\.com#alice@example\.com/)
  assert.equal(out.includes('/opt/private'), false)
  assert.equal(out.includes('/foo/bar'), false)
  assert.match(out, /\/api\/internal/)
  assert.match(out, /\/v2\/items/)
  assert.match(out, /\[path\]\/node_modules\/@deepseek-ai\/dsh-llm\/src\/a\.js:12:3/)
  for (const leaked of ['abc123', 'def456', 'ghi789', 'jkl012', 'mno345', 'pqr678', 'stu901', 'vwx234', 'yza567', 'bcd890', 'efg123', 'hij456']) {
    assert.equal(out.includes(leaked), false, leaked)
  }
})

test('path scrubbing handles Windows case, trailing line colons, encoded file URLs, and UNC paths', () => {
  const win = cleanText('c:\\users\\me\\secret\\file:12:3', { home: '', paths: [['C:\\Users\\Me\\Secret\\file', '[win-file]']] })
  assert.equal(win, '[win-file]:12:3')
  const encoded = cleanText('open file:///Users/Shared/A%20B/x', { home: '', paths: [['/Users/Shared/A B', '[home-base]']] })
  assert.equal(encoded, 'open file://[home-base]/x')
  assert.equal(cleanText('copy \\\\server\\share\\secret\\x', { home: '' }), 'copy [path]')
})

test('entries re-clean private names structurally, drop private ids, and never nest labels', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-re-clean-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(console, 'error', () => {})
  const rt = host(home, {
    state: {
      bots: {
        pub: { id: 'pub', name: 'Chief', model: 'deepseek/deepseek-chat' },
        priv: { id: 'priv', name: 'a', private: true, sessionId: 'session-private', model: 'deepseek-mycorp/internal-v1' },
      },
      mainBotIds: ['pub'],
      rooms: {
        'room-private': { id: 'room-private', name: 'g', members: ['pub', 'priv'] },
      },
      privateArchives: [{ id: 'archive-private', name: 'Bot', sessionIds: ['archive-session-private'] }],
    },
    selfOf: id => (id === 'session-private' || id === 'priv' ? 'priv' : undefined),
  })
  rt.noteFailure({
    source: 'turn',
    text: 'priv failed in room-private with archive-private',
    code: 'a',
    requestId: 'a',
    bot: 'a',
    where: 'group "g"',
    sessionId: 'session-private',
    botId: 'priv',
  })
  const [entry] = await rt.diagnostics.entries()
  assert.equal(entry.bot, '[private Bot]')
  assert.equal(entry.where, 'group "[private group]"')
  assert.equal(entry.sessionId, undefined)
  assert.equal(entry.botId, undefined)
  assert.equal(entry.code, 'a')
  assert.equal(entry.requestId, 'a')
  assert.doesNotMatch(entry.text, /\bpriv\b/)
  assert.equal(entry.text.includes('room-private'), false)
  assert.equal(entry.text.includes('archive-private'), false)

  const report = await rt.diagnostics.report()
  assert.match(report.markdown, /custom\/\[hidden\]/)
  assert.equal(report.markdown.includes('deepseek-mycorp'), false)
  assert.equal(report.markdown.includes('internal-v1'), false)
  assert.doesNotMatch(report.markdown, /\[private \[private/)
  await rt.stop()
})

test('a private Bot named Bot or a does not recursively nest labels or corrupt prose', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-nesting-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(console, 'error', () => {})
  const rt = host(home, {
    state: {
      bots: {
        pub: { id: 'pub', name: 'Chief' },
        priv: { id: 'priv', name: 'Bot', private: true, sessionId: 'private-session' },
      },
      mainBotIds: ['pub'],
      rooms: {},
    },
  })
  rt.noteFailure({ text: 'Bot failed. Botnet and aBot stay public words.', bot: 'Bot', sessionId: 'private-session' })
  const [entry] = await rt.diagnostics.entries()
  assert.equal(entry.text, '[private Bot] failed. Botnet and aBot stay public words.')
  assert.equal(entry.bot, '[private Bot]')
  assert.doesNotMatch(entry.text, /\[private \[private/)
  assert.equal(entry.sessionId, undefined)
  await rt.stop()
})

test('cleanText handles file URIs, quoted paths, encoded query keys, atomic routes, and large input linearly', () => {
  const fileAndPaths = cleanText([
    'open file:///api/secret/x file://host/Users/<user>/y',
    'quoted "/Users/<user>/My Project/file.txt" and \'C:\\Users\\<user>\\My Name\\a.txt\'',
  ].join(' '), { home: '', replacements: [['My Project', '[private Bot]'], ['My Name', '[private Bot]']] })
  assert.match(fileAndPaths, /file:\/\/\[path\]/)
  assert.equal(fileAndPaths.includes('/api/secret'), false)
  assert.equal(fileAndPaths.includes('file://host/Users'), false)
  assert.match(fileAndPaths, /"\[path\]"/)
  assert.match(fileAndPaths, /'\[path\]'/)
  assert.equal(fileAndPaths.includes('My Project'), false)
  assert.equal(fileAndPaths.includes('My Name'), false)

  const query = cleanText('https://x/cb?%61pi_key=secret1&ok=1&client_secret=secret2&x-api-key=secret3#next=abc', { home: '', replacements: [['api', '[private Bot]']] })
  assert.equal(query, 'https://x/cb?%61pi_key=[hidden]&ok=1&client_secret=[hidden]&x-api-key=[hidden]#next=abc')

  const atomic = cleanText('POST /data/export GET /api/health [secret:TOKEN] [redacted:x] /opt/private/x', {
    home: '',
    replacements: [['GET', '[private Bot]'], ['secret', '[private Bot]'], ['data', '[private Bot]'], ['api', '[private Bot]'], ['TOKEN', '[private Bot]']],
  })
  // A private identifier inside a route segment must still be scrubbed, while the
  // structural tokens GET and api of the route itself stay readable.
  assert.match(atomic, /POST \/\[private Bot\]\/export/)
  assert.equal(atomic.includes('POST /data/export'), false)
  assert.match(atomic, /GET \/api\/health/)
  assert.match(atomic, /\[secret:TOKEN\]/)
  assert.match(atomic, /\[redacted:x\]/)
  assert.equal(atomic.includes('/opt/private'), false)

  // A question mark inside a query parameter value does not end the value
  // (RFC 3986), so the whole credential up to the next delimiter is redacted.
  const ambiguous = cleanText('https://x/?token=abc?secret123&next=ok', { home: '' })
  assert.equal(ambiguous, 'https://x/?token=[hidden]&next=ok')
  assert.equal(ambiguous.includes('secret123'), false)

  // Redaction passes compose: a sensitive query parameter on a file URI or a local
  // path must not exempt the path itself, and the path must not swallow the
  // redacted parameter.
  const fileQuery = cleanText('open file:///Users/Shared/project/doc.md?token=secret done', { home: '' })
  assert.equal(fileQuery, 'open file://[path]?token=[hidden] done')
  assert.equal(fileQuery.includes('Shared/project'), false)
  assert.equal(fileQuery.includes('secret'), false)
  // A plain POSIX path is not a URI: `?` and `#` are valid filename characters, so
  // the credential scanner may still hide `token=secret` but the path pass must not
  // split there. The whole token collapses into one [path] — the already-redacted
  // query span goes with it, which is strictly more private.
  const pathQuery = cleanText('path /Users/Shared/project/doc.md?token=secret end', { home: '' })
  assert.equal(pathQuery, 'path [path] end')
  assert.equal(pathQuery.includes('Shared/project'), false)
  assert.equal(pathQuery.includes('secret'), false)

  // A private Bot id or short name inside an HTTP route is scrubbed without
  // destroying the surrounding route structure.
  const route = cleanText('GET /api/bots/abc123/messages and abc123 POST /u/ab/keys', {
    home: '',
    replacements: [['abc123', '[private Bot]', 'id'], ['ab', '[private Bot]', 'id'], ['u', '[private Bot]', 'id']],
  })
  assert.equal(route.includes('abc123'), false)
  assert.equal(route.includes('/u/ab/keys'), false)
  assert.match(route, /GET \/api\/bots\/\[private Bot\]\/messages/)
  assert.match(route, /POST \/\[private Bot\]\/\[private Bot\]\/keys/)

  const unit = 'POST /data/export and /opt/private/x; '
  const small = unit.repeat(2500)
  const large = unit.repeat(20_000)
  assert.ok(large.length >= 700_000)
  const measureCpuMs = (input) => {
    const started = process.cpuUsage()
    const scrubbed = cleanText(input, { home: '' })
    const diff = process.cpuUsage(started)
    assert.ok(scrubbed.startsWith('POST /data/export and [path]; '))
    assert.equal(scrubbed.includes('/opt/private'), false)
    return (diff.user + diff.system) / 1000
  }
  const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
  // Warm up V8 JIT before measuring scaling so cold-start compilation does not skew samples.
  measureCpuMs(small)
  measureCpuMs(small)
  const smallSamples = []
  const largeSamples = []
  for (let i = 0; i < 3; i += 1) {
    smallSamples.push(measureCpuMs(small))
    largeSamples.push(measureCpuMs(large))
  }
  const smallCpuMs = median(smallSamples)
  const largeCpuMs = median(largeSamples)
  // An 8x input jump (95,000 -> 760,000 chars) scales ~8x for O(n) (~10.1x for O(n log n))
  // versus ~64x for O(n^2). Measure process CPU time (immune to CI runner preemption)
  // with a 20ms floor so Windows 15.6ms timer ticks cannot inflate the ratio.
  const ratio = largeCpuMs / Math.max(smallCpuMs, 20)
  const fmt = values => values.map(v => v.toFixed(1)).join(', ')
  assert.ok(
    largeCpuMs < 5000 && ratio < 24,
    `${large.length}-char repeated-command input must scale sub-quadratically (<5000ms CPU and <24x of ${small.length}-char), took ${largeCpuMs.toFixed(1)}ms CPU vs ${smallCpuMs.toFixed(1)}ms CPU (ratio=${ratio.toFixed(1)}x; small=[${fmt(smallSamples)}], large=[${fmt(largeSamples)}])`,
  )
})

test('private-source entries scrub archived, group, and short identifiers before export', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-private-ids-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(console, 'error', () => {})
  const rt = host(home, {
    state: {
      bots: {
        pub: { id: 'pub', name: 'Chief' },
        p: { id: 'p', name: 'a', private: true, sessionId: 'ps' },
      },
      mainBotIds: ['pub'],
      rooms: {
        g: {
          id: 'g',
          name: 'g',
          sessionId: 'gs',
          members: ['pub', 'p'],
          sessions: { p: 'sp', pub: 'qs' },
          segments: { p: [{ sessionId: 'os' }] },
          parts: [{ sessionId: 'pt' }],
        },
      },
      privateArchives: [{ id: 'ar', name: 'Archived', sessionIds: ['as'] }],
    },
    selfOf: id => (id === 'p' || id === 'ps' ? 'p' : undefined),
  })
  rt.noteFailure({
    source: 'turn',
    text: 'a p ps as gs sp qs os pt failed',
    bot: 'a',
    where: 'group "g"',
    sessionId: 'ps',
    botId: 'p',
  })
  rt.noteFailure({ source: 'host', text: 'background mention as qs pt', bot: 'Chief' })
  const [privateEntry, publicEntry] = await rt.diagnostics.entries()
  for (const leaked of [' a ', ' p ', ' ps ', ' as ', ' gs ', ' sp ', ' qs ', ' os ', ' pt ']) {
    assert.equal(` ${privateEntry.text} `.includes(leaked), false, leaked)
  }
  assert.equal(privateEntry.sessionId, undefined)
  assert.equal(privateEntry.botId, undefined)
  assert.equal(privateEntry.bot, '[private Bot]')
  assert.equal(privateEntry.where, 'group "[private group]"')
  for (const leaked of ['as', 'qs', 'pt']) assert.equal(publicEntry.text.includes(leaked), false, leaked)
  const report = await rt.diagnostics.report()
  for (const leaked of ['ps', 'archived session as', ' sp ', ' qs ', ' os ', ' pt ']) {
    assert.equal(report.markdown.includes(leaked), false, leaked)
  }
  await rt.stop()
})

test('a query credential embedding an earlier placeholder is hidden to its real end', () => {
  // The secret masker runs before the query scanner, so a saved secret inside a
  // query value is already `[secret:...]` when the scanner arrives. A bracket must
  // not end the value scan: the credential tail after the placeholder is part of
  // the same token and the ENTIRE value becomes one [hidden].
  const withSecret = cleanText('https://x/?token=aaSECRETDEMObbccdd&next=ok', {
    home: '',
    redact: value => value.replaceAll('SECRETDEMO', '[secret:DEMO]'),
  })
  assert.equal(withSecret, 'https://x/?token=[hidden]&next=ok')
  assert.equal(withSecret.includes('bbccdd'), false)
  // The same composition with a private name (or any other placeholder-producing
  // replacement) inside the credential value.
  const withName = cleanText('https://x/?token=aaPrivateDiarybbccdd&next=ok', {
    home: '',
    replacements: [['PrivateDiary', '[private Bot]']],
  })
  assert.equal(withName, 'https://x/?token=[hidden]&next=ok')
  assert.equal(withName.includes('bbccdd'), false)
})

test('a quoted file URI already containing a placeholder still collapses to file://[path]', () => {
  // The path segment was redacted by an earlier pass; the URI must not be skipped
  // over that placeholder, and the already-redacted query suffix stays attached.
  const out = cleanText('open "file:///Users/Shared/secret/abc12345678/doc.md?token=abc" end', {
    home: '',
    replacements: [['abc12345678', '[private Bot]', 'id']],
  })
  assert.equal(out, 'open "file://[path]?token=[hidden]" end')
  assert.equal(out.includes('Shared/secret'), false)
  assert.equal(out.includes('doc.md'), false)
})

test('a plain POSIX path keeps ? and # as filename characters inside the redacted token', () => {
  // POSIX paths are not URIs: `?v=1#draft.txt` is the name of the file, not a
  // query, and must not leak as a suffix after the [path] label.
  const out = cleanText('path /Users/Shared/my?secret#file.txt end', { home: '' })
  assert.equal(out, 'path [path] end')
  assert.equal(out.includes('my?secret'), false)
  assert.equal(out.includes('draft'), false)
  const versioned = cleanText('cat /Users/Shared/dir/report?v=1#draft.txt done', { home: '' })
  assert.equal(versioned, 'cat [path] done')
  assert.equal(versioned.includes('report'), false)
})

test('a one or two character private Bot name is scrubbed in a route segment of any entry', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-short-route-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(console, 'error', () => {})
  const rt = host(home, {
    state: {
      bots: {
        pub: { id: 'pub', name: 'Chief', model: 'deepseek-official/deepseek-chat' },
        priv: { id: 'priv', name: 'Al', private: true, model: 'deepseek-official/deepseek-chat' },
        priv2: { id: 'priv2', name: '秘', private: true, model: 'deepseek-official/deepseek-chat' },
      },
      mainBotIds: ['pub'],
      rooms: {},
    },
  })
  // A NON-private entry (owned by the public Bot) still leaks the private Bot's
  // short display name when it appears as a route segment or mention.
  rt.noteFailure({
    source: 'api',
    text: 'GET /bots/Al/messages failed for @Al; plain prose about Al stays, Alone stays, almost stays',
    bot: 'Chief',
  })
  const [entry] = await rt.diagnostics.entries()
  assert.equal(entry.bot, 'Chief', 'the public owner is not redacted')
  assert.match(entry.text, /GET \/bots\/\[private Bot\]\/messages/)
  assert.match(entry.text, /@\[private Bot\]/)
  assert.match(entry.text, /prose about Al stays/, 'the short name in plain prose is not scrubbed in a non-private entry')
  assert.match(entry.text, /Alone stays/)
  assert.match(entry.text, /almost stays/)

  // One non-ASCII character names follow the same rule.
  rt.noteFailure({
    source: 'api',
    text: 'POST /rooms/秘/chat failed for @秘, but 秘 in prose stays',
    bot: 'Chief',
  })
  const [, second] = await rt.diagnostics.entries()
  assert.match(second.text, /POST \/rooms\/\[private Bot\]\/chat/)
  assert.match(second.text, /@\[private Bot\]/)
  assert.match(second.text, /but 秘 in prose stays/)
  await rt.stop()
})

test('an entry from a custom provider hides a model that starts with a known provider prefix', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-custom-prefixed-model-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(console, 'error', () => {})
  const rt = host(home, {
    state: {
      bots: { pub: { id: 'pub', name: 'Chief', model: 'deepseek-official/deepseek-chat' } },
      mainBotIds: ['pub'],
      rooms: {},
    },
  })
  // `openai/internal-v1` LOOKS like a known provider's model ref, but the entry is
  // already attributed to a custom provider: the model string still identifies the
  // private deployment behind that gateway and must never be exported.
  rt.noteFailure({
    source: 'turn',
    text: 'call failed',
    bot: 'Chief',
    provider: 'corp-gateway',
    model: 'openai/internal-v1',
    appliedModel: 'anthropic/internal-v2',
    modelRef: 'google/internal-v3',
  })
  const [entry] = await rt.diagnostics.entries()
  assert.equal(entry.provider, 'custom/[hidden]')
  assert.equal(entry.model, 'custom/[hidden]')
  assert.equal(entry.appliedModel, 'custom/[hidden]')
  assert.equal(entry.modelRef, 'custom/[hidden]')
  await rt.stop()
})

test('custom provider and model identifiers are scrubbed inside structured log entries', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-custom-model-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(console, 'error', () => {})
  const rt = host(home, {
    state: {
      bots: { pub: { id: 'pub', name: 'Chief', model: 'corp-gateway/internal-model' } },
      mainBotIds: ['pub'],
      rooms: {},
    },
  })
  rt.noteFailure({
    source: 'turn',
    text: 'corp-gateway/internal-model failed',
    bot: 'Chief',
    provider: 'corp-gateway',
    model: 'internal-model',
  })
  const [entry] = await rt.diagnostics.entries()
  assert.equal(entry.provider, 'custom/[hidden]')
  assert.equal(entry.model, 'custom/[hidden]')
  assert.equal(entry.text.includes('corp-gateway'), false)
  assert.equal(entry.text.includes('internal-model'), false)
  await rt.stop()
})

test('an entry from a custom provider hides a bare model name that is not in bot state', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-custom-bare-model-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(console, 'error', () => {})
  const rt = host(home, {
    state: {
      bots: { pub: { id: 'pub', name: 'Chief', model: 'deepseek-official/deepseek-chat' } },
      mainBotIds: ['pub'],
      rooms: {},
    },
  })
  rt.noteFailure({
    source: 'turn',
    text: 'call failed',
    bot: 'Chief',
    provider: 'corp-gateway',
    model: 'unregistered-internal-model',
  })
  const [entry] = await rt.diagnostics.entries()
  assert.equal(entry.provider, 'custom/[hidden]')
  assert.equal(entry.model, 'custom/[hidden]')
  assert.equal(entry.model.includes('unregistered'), false)
  await rt.stop()
})

test('warnings send only cleaned text to the logger and stderr', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const values = ['synthetic-api-key-123456', 'synthetic-bearer-token-12345', 'synthetic-query-token-12345']
  const error = new Error(`api_key=${values[0]} Bearer ${values[1]} https://example.invalid/?token=${values[2]}`)
  error.stack = `${error.name}: ${error.message}\n    at fake (https://example.invalid/?token=${values[2]}:1:1)`
  const warnings = []
  const stderr = []
  const quiet = t.mock.method(console, 'error', (...args) => stderr.push(args.join(' ')))
  const rt = host(home, { config: { diagnosticsFile: false } })
  rt.ctx.logger.warn = (...args) => warnings.push(args)
  rt.warn('ds-bot: warning: %s', error)
  quiet.mock.restore()

  assert.equal(warnings[0][0], '%s')
  assert.match(warnings[0][1], /\[hidden\]/)
  assert.match(stderr[0], /\[hidden\]/)
  assert.match(stderr[0], /at fake/)
  for (const value of values) {
    assert.equal(warnings.flat().join('\n').includes(value), false)
    assert.equal(stderr.join('\n').includes(value), false)
  }
})

test('diagnostics append fallback redacts an error message', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const value = 'synthetic-api-key-append-123456'
  const stderr = []
  const quiet = t.mock.method(console, 'error', (...args) => stderr.push(args.join(' ')))
  const rt = host(home)
  const originalAppend = fsp.appendFile
  fsp.appendFile = async (path, ...args) => {
    if (path === join(home, 'logs', 'diagnostics.jsonl')) throw new Error(`synthetic append failure api_key=${value}`)
    return originalAppend(path, ...args)
  }
  syncBuiltinESMExports()
  try {
    rt.noteFailure({ text: 'synthetic entry' })
    await rt.diagnostics.clear()
  } finally {
    fsp.appendFile = originalAppend
    syncBuiltinESMExports()
    quiet.mock.restore()
  }
  assert.equal(stderr.join('\n').includes(value), false)
  assert.match(stderr.join('\n'), /api_key=\[hidden\]/)
})

// #226: a test removed `home` right after the stop while a warning was still being
// written there, and the removal failed with ENOTEMPTY.
test('a stop waits for the log writes queued before it, and nothing is written after it', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(console, 'error', () => {})
  const log = join(home, 'logs', 'diagnostics.jsonl')
  const originalAppend = fsp.appendFile
  let reached
  const appending = new Promise((resolve) => { reached = resolve })
  let release
  const gate = new Promise((resolve) => { release = resolve })
  fsp.appendFile = async (...args) => {
    reached()
    await gate
    return originalAppend(...args)
  }
  syncBuiltinESMExports()
  t.after(() => {
    fsp.appendFile = originalAppend
    syncBuiltinESMExports()
  })
  const rt = host(home)
  rt.warn('ds-bot: before the stop')
  await appending
  let stopped = false
  const stopping = rt.stop().then(() => { stopped = true })
  await Promise.resolve()
  assert.equal(stopped, false, 'the stop waits for the write in progress')
  release()
  await stopping
  assert.match(readFileSync(log, 'utf8'), /before the stop/)

  rt.warn('ds-bot: after the stop')
  await rt.diagnostics.clear()
  // A write queued after the stop would be part of what a second stop waits for.
  await rt.stop()
  const lines = readFileSync(log, 'utf8').trim().split('\n')
  assert.equal(lines.length, 1, 'neither the warning nor the clear reached the file')
  assert.match(lines[0], /before the stop/)
  assert.equal((await rt.diagnostics.entries()).length, 0, 'the clear still empties the list in memory')
})

test('reportMarkdown says when nothing went wrong', () => {
  const text = reportMarkdown({ facts: { botVersion: '0.1.0', os: 'linux' } })
  assert.match(text, /No host errors recorded\./)
  assert.doesNotMatch(text, /DSH \|/)
})

test('errorCode tells refusals from DS Bot faults', () => {
  assert.equal(errorCode(new Error('Unknown Bot')), 'bot/refused')
  assert.equal(errorCode(new TypeError('x is undefined')), 'bot/internal')
  assert.equal(errorCode(Object.assign(new Error('no'), { code: 'ENOENT' })), 'bot/internal')
  assert.equal(errorCode(Object.assign(new Error('no'), { code: 'ERR_SQLITE_ERROR' })), 'bot/internal')
  assert.equal(errorCode(Object.assign(new Error('no'), { code: 'ERR_INVALID_ARG_TYPE' })), 'bot/internal')
  assert.equal(errorCode(Object.assign(new Error('no'), { code: 'bot/read-only' })), 'bot/read-only')
})

test('turnFailure drops AUTH messages and keeps the facts', () => {
  assert.deepEqual(turnFailure({ code: 'AUTH', message: 'bad key sk-12***34', status: 401 }), { code: 'AUTH', message: '', status: 401 })
  assert.deepEqual(turnFailure({ code: 'RATE_LIMIT', message: ' slow down ', requestId: 'r1' }), { code: 'RATE_LIMIT', message: 'slow down', requestId: 'r1' })
  assert.deepEqual(turnFailure(undefined), { code: 'UNKNOWN', message: '' })
  assert.equal(failureLine({ code: 'SERVER', status: 503, message: 'busy' }), 'SERVER 503: busy')
})

test('a 403 content audit is not an AUTH failure, and keeps its body and request id', () => {
  const body = 'upstream 403 request-id=00000000-0000-4000-8000-000000000000: {"error":{"message":"内容审计命中风险规则，请调整输入后重试","type":"content_policy_violation"}}'
  assert.deepEqual(turnFailure({ code: 'AUTH', status: 403, message: body }), {
    code: 'CONTENT_POLICY',
    message: body,
    status: 403,
    requestId: '00000000-0000-4000-8000-000000000000',
  })
  // A real auth failure keeps AUTH and still loses the provider text.
  assert.deepEqual(turnFailure({ code: 'AUTH', status: 401, message: 'invalid api key' }), { code: 'AUTH', message: '', status: 401 })
  // A 403 without an audit body stays as DSH classified it.
  assert.deepEqual(turnFailure({ code: 'AUTH', status: 403, message: 'forbidden' }), { code: 'AUTH', message: '', status: 403 })
  // A structured request id wins over one found in the text.
  assert.equal(turnFailure({ code: 'AUTH', status: 403, message: body, requestId: 'r1' }).requestId, 'r1')
})

function turnsHost() {
  let listener
  const delivered = []
  const noted = []
  const rt = {
    ctx: { on: (name, fn) => { if (name === 'session/event') listener = fn } },
    state: { exchangeTurns: {}, questions: {} },
    bots: { a: { id: 'a', name: 'Chief' }, b: { id: 'b', name: 'Writer' } },
    isBotSession: () => true,
    roomOf: () => undefined,
    groupOwners: new Map(),
    chatOwners: new Map(),
    botOf: id => rt.bots[id],
    selfOf: id => id,
    save: async () => {},
    deliver: async (args) => { delivered.push(args) },
    noteFailure: entry => noted.push(entry),
    warn() {},
    switchJobs: () => [],
    userWrote() {},
  }
  installTurns(rt)
  let seq = 0
  const emit = (id, type, data, session) => listener(session ?? { id }, { type, seq: ++seq, data })
  return { rt, emit, delivered, noted }
}

const failed = { kind: 'error', error: { code: 'SERVER', message: 'upstream busy', status: 503 } }

test('a failed reply to message_bot tells the sender instead of leaving it waiting', () => {
  const { emit, delivered, noted } = turnsHost()
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: [{ type: 'text', text: 'hi' }], source: { kind: SOURCE_KIND, role: 'request', senderSessionId: 'a', exchangeId: 'x1' } })
  emit('b', 'turn/end', { turn: 1, reason: failed })
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].toId, 'a')
  assert.equal(delivered[0].role, 'reply')
  assert.equal(delivered[0].replyTo, 'x1')
  assert.match(delivered[0].text, /^Writer could not answer your message: its model call failed \(SERVER 503: upstream busy\)/)
  assert.deepEqual(noted.map(entry => [entry.source, entry.code, entry.bot, entry.where]), [['turn', 'SERVER', 'Writer', 'own chat']])
})

test('a failed group turn fails its waiter; a stopped one counts as no answer', () => {
  const { rt, emit } = turnsHost()
  rt.roomWaiters.set('r1', { resolve: () => assert.fail('resolved'), fail: failure => rt.roomWaiters.failed = failure })
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: [], source: { kind: SOURCE_KIND, role: 'room', exchangeId: 'r1' } })
  emit('b', 'turn/end', { turn: 1, reason: failed })
  assert.deepEqual(rt.roomWaiters.failed, { code: 'SERVER', message: 'upstream busy', status: 503 })

  let value
  rt.roomWaiters.set('r2', { resolve: reply => { value = reply }, fail: () => assert.fail('failed') })
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: [], source: { kind: SOURCE_KIND, role: 'room', exchangeId: 'r2' } })
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  assert.equal(value, null)
})

// The failures the repair card is for, as the client reads them from `bot.blocked`.
test('the failures that block a Bot are the ones only the user can fix', () => {
  assert.deepEqual([...BLOCKING_CODES], ['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'AUTH', 'QUOTA', 'ACCOUNT_QUOTA', 'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_SIGNED_OUT', 'ACCOUNT_TOKEN_INVALID', 'LOCAL_AGENT_MISSING', 'LOCAL_AGENT_SIGNIN', 'LOCAL_AGENT_QUOTA', 'LOCAL_AGENT_EXIT', 'LOCAL_AGENT_ERROR'])
})

test('a local-agent error is reported and blocks the Bot', () => {
  const { rt, emit, noted } = turnsHost()
  const session = { id: 'b', requestHeader: () => ({ config: { provider: 'local-acp-fake', model: 'default' } }) }
  const error = { code: 'LOCAL_AGENT_ERROR', message: 'the local agent failed' }
  emit('b', 'turn/start', { turn: 1 }, session)
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'error', error } }, session)
  assert.deepEqual(noted.map(entry => [entry.code, entry.text]), [[error.code, error.message]])
  assert.equal(rt.bots.b.blocked?.code, error.code)
  assert.equal(rt.bots.b.blocked?.provider, 'local-acp-fake')
})

test('a failure only the user can fix blocks its Bot with the facts, never the message, until a turn completes', () => {
  const { rt, emit } = turnsHost()
  const fail = (turn, error, session) => {
    emit('b', 'turn/start', { turn }, session)
    emit('b', 'turn/end', { turn, reason: { kind: 'error', error } }, session)
  }
  rt.bots.b.appliedModel = 'deepseek-official/deepseek-v4-flash'
  fail(1, { code: 'AUTH', message: 'bad key sk-12***34', status: 401, requestId: 'r1' })
  const { at, ...facts } = rt.bots.b.blocked
  assert.deepEqual(facts, { code: 'AUTH', status: 401, requestId: 'r1', provider: 'deepseek-official', sessionId: 'b' })
  assert.equal(typeof at, 'number')
  // The route of the request that failed names the provider.
  const account = { id: 'b', requestHeader: () => ({ config: { provider: 'deepseek-account', model: 'deepseek-v4-flash' } }) }
  fail(2, { code: 'ACCOUNT_TOKEN_INVALID', message: '' }, account)
  assert.deepEqual(Object.keys(rt.bots.b.blocked), ['code', 'provider', 'sessionId', 'at'])
  assert.equal(rt.bots.b.blocked.provider, 'deepseek-account')
  // A failure a retry can fix, or a stopped turn, leaves the block as it is.
  fail(3, { code: 'SERVER', message: 'busy', status: 503 })
  emit('b', 'turn/start', { turn: 4 })
  emit('b', 'turn/end', { turn: 4, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  assert.equal(rt.bots.b.blocked.code, 'ACCOUNT_TOKEN_INVALID')
  emit('b', 'turn/start', { turn: 5 })
  emit('b', 'turn/end', { turn: 5, reason: { kind: 'completed' } })
  assert.equal(rt.bots.b.blocked, undefined)
})

test('a greeting a key, a sign-in or a balance stopped is held again; one that failed otherwise is not', () => {
  const { rt, emit } = turnsHost()
  const held = []
  rt.chatOwners.set('b', 'b')
  rt.holdKickoffAgain = id => held.push(id)
  rt.userAnswered = () => {}
  const greet = (turn, error) => {
    emit('b', 'turn/start', { turn })
    emit('b', 'user/message', { content: [{ type: 'text', text: '[Bot team setup]\nhi' }], source: { kind: SOURCE_KIND, role: 'kickoff', exchangeId: `k${turn}` } })
    emit('b', 'turn/end', { turn, reason: { kind: 'error', error } })
  }
  greet(1, { code: 'QUOTA', message: 'Insufficient Balance', status: 402 })
  greet(2, { code: 'SERVER', message: 'busy', status: 503 })
  assert.deepEqual(held, ['b'])
})

test('a completed turn the user opened, or a Retry, answers the message a greeting was held for', () => {
  const { rt, emit } = turnsHost()
  const answered = []
  rt.chatOwners.set('b', 'b')
  rt.userAnswered = id => answered.push(id)
  const run = (turn, source) => {
    emit('b', 'turn/start', { turn })
    emit('b', 'user/message', { content: [{ type: 'text', text: 'hi' }], source })
    emit('b', 'turn/end', { turn, reason: { kind: 'completed' } })
  }
  run(1, { kind: 'user' })
  run(2, { kind: SOURCE_KIND, role: 'request', senderSessionId: 'a', exchangeId: 'x1' })
  run(3, { kind: SOURCE_KIND, role: 'continue', exchangeId: 'c1' })
  assert.deepEqual(answered, ['b', 'b'])
})

test('a key lifts the key failures of the providers that read it, a sign-in the account ones, nothing a balance', () => {
  const { rt } = turnsHost()
  const blocked = {
    official: { code: 'AUTH', provider: 'deepseek-official' },
    stepfun: { code: 'MISSING_CREDENTIAL', provider: 'stepfun' },
    unknown: { code: 'INVALID_CREDENTIAL' },
    keyless: { code: 'AUTH', provider: 'ollama' },
    account: { code: 'ACCOUNT_TOKEN_INVALID', provider: 'deepseek-account' },
    lapsed: { code: 'ACCOUNT_SIGNED_OUT', provider: 'deepseek-account' },
    balance: { code: 'QUOTA', provider: 'deepseek-official' },
    accountBalance: { code: 'ACCOUNT_QUOTA', provider: 'deepseek-account' },
  }
  const reset = () => {
    rt.state.bots = Object.fromEntries(Object.entries(blocked).map(([id, facts]) => [id, { id, name: id, blocked: { ...facts, at: 1 } }]))
  }
  const released = []
  rt.releaseKickoff = async (bot) => { released.push(bot.id); return false }
  rt.keyRefs = () => new Map([['deepseek-official', 'DEEPSEEK_API_KEY'], ['stepfun', 'STEPFUN_API_KEY']])
  const still = () => Object.values(rt.state.bots).filter(bot => bot.blocked !== undefined).map(bot => bot.id)

  reset()
  rt.unblockBots({ ref: 'DEEPSEEK_API_KEY' })
  assert.deepEqual(released, ['official', 'unknown', 'keyless'])
  assert.deepEqual(still(), ['stepfun', 'account', 'lapsed', 'balance', 'accountBalance'])

  released.length = 0
  reset()
  rt.unblockBots({ signedIn: true })
  assert.deepEqual(released, ['account', 'lapsed'])

  // With no provider map to read, any key may be the fix.
  released.length = 0
  reset()
  rt.keyRefs = () => { throw new Error('no settings') }
  rt.unblockBots({ ref: 'DEEPSEEK_API_KEY' })
  assert.deepEqual(released, ['official', 'stepfun', 'unknown', 'keyless'])

  // A provider listed with its key again lifts only what its missing key blocked.
  released.length = 0
  reset()
  rt.unblockBots({ keyed: new Set(['stepfun', 'deepseek-official', 'ollama']) })
  assert.deepEqual(released, ['stepfun'])

  released.length = 0
  reset()
  rt.unblockBots()
  assert.deepEqual(released, [])
  assert.equal(still().length, Object.keys(blocked).length)
})

test('a Bot saved with a null block is skipped when a fix lifts the others', () => {
  const { rt } = turnsHost()
  rt.state.bots = {
    empty: { id: 'empty', name: 'empty', blocked: null },
    official: { id: 'official', name: 'official', blocked: { code: 'AUTH', provider: 'deepseek-official', at: 1 } },
  }
  const released = []
  rt.releaseKickoff = async (bot) => { released.push(bot.id); return false }
  rt.keyRefs = () => new Map([['deepseek-official', 'DEEPSEEK_API_KEY']])
  for (const fix of [{ keyed: new Set(['deepseek-official']) }, { signedIn: true }, { ref: 'DEEPSEEK_API_KEY' }]) {
    assert.doesNotThrow(() => rt.unblockBots(fix))
  }
  assert.deepEqual(released, ['official'])
  assert.equal(rt.state.bots.official.blocked, undefined)
})

test('Retry adds no turn while a greeting is on its way or a turn runs in the Bot\'s chat', async () => {
  const { rt, emit, delivered } = turnsHost()
  rt.chatOf = id => id
  rt.releaseKickoff = async () => false
  let out = true
  rt.greetingOut = () => out
  await rt.resumeBot(rt.bots.b)
  out = false
  emit('b', 'turn/start', { turn: 1 })
  await rt.resumeBot(rt.bots.b)
  assert.equal(delivered.length, 0)
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await rt.resumeBot(rt.bots.b)
  assert.deepEqual(delivered.map(args => args.role), ['continue'])
})

// #637: the route a refused turn ran on is read from the Session's request header,
// not from the Bot's record — a group Session may carry another Bot's route.
test('a turn refused for not being a model endpoint refuses that route', () => {
  const { rt, emit } = turnsHost()
  const calls = []
  rt.routeRefused = async (ref, bot) => { calls.push([ref, bot?.id]) }
  const session = { id: 'b', requestHeader: () => ({ config: { provider: 'external', model: 'default' } }) }
  emit('b', 'turn/start', { turn: 1 }, session)
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'HOSTED_ENGINE_ROUTE', message: 'provider "external" is a hosted loop engine route, not a model endpoint' } } }, session)
  assert.deepEqual(calls, [['external/default', 'b']])
  // An ordinary failure takes no such path.
  emit('b', 'turn/start', { turn: 2 }, session)
  emit('b', 'turn/end', { turn: 2, reason: failed }, session)
  assert.equal(calls.length, 1)
})

// #1937: the first sign that a Session's selection names a provider with no adapter is
// a turn that fails before its request leaves. The Bot's model is applied again there,
// which rewrites the selection, so the next turn can run.
test('a turn refused for a Session with no adapter applies the Bot model again', () => {
  const { rt, emit } = turnsHost()
  const calls = []
  rt.reapplyModel = async (bot, sessionId) => { calls.push([bot?.id, sessionId]) }
  const session = { id: 'b', requestHeader: () => ({ config: { provider: 'gone', model: 'x' } }) }
  emit('b', 'turn/start', { turn: 1 }, session)
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'NO_ADAPTER', message: 'no adapter registered for provider "gone"' } } }, session)
  assert.deepEqual(calls, [['b', 'b']])
  // A model DSH no longer serves is the same kind of failure.
  emit('b', 'turn/start', { turn: 2 }, session)
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'error', error: { code: 'UNKNOWN_MODEL', message: 'unknown model' } } }, session)
  assert.deepEqual(calls, [['b', 'b'], ['b', 'b']])
  // An ordinary failure takes no such path.
  emit('b', 'turn/start', { turn: 3 }, session)
  emit('b', 'turn/end', { turn: 3, reason: failed }, session)
  assert.equal(calls.length, 2)
  // A group's own Session heals its selection with force too.
  const room = { id: 'r1', members: ['b'] }
  const roomCalls = []
  rt.roomOf = id => (id === 'r1' ? room : undefined)
  rt.selectRoomSession = async (sessionId, target, options) => { roomCalls.push([sessionId, target?.id, options?.force]) }
  const roomSession = { id: 'r1', requestHeader: () => ({ config: { provider: 'gone', model: 'x' } }) }
  emit('r1', 'turn/start', { turn: 1 }, roomSession)
  emit('r1', 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'NO_ADAPTER', message: 'no adapter registered for provider "gone"' } } }, roomSession)
  assert.deepEqual(roomCalls, [['r1', 'r1', true]])
})

test('a turn start retries a model that failed to apply before it', () => {
  const { rt, emit } = turnsHost()
  const calls = []
  rt.retryModel = async botId => { calls.push(botId) }
  emit('b', 'turn/start', { turn: 1 })
  assert.deepEqual(calls, ['b'])
})

test('issueUrl fills the issue form, keeps the versions when the errors are too long, and falls back to the clipboard', async () => {
  const { issueUrl } = await import('../src/client/diagnostics.js')
  const base = 'https://github.com/Fei-Craft/DS-Bot/issues/new'
  const short = issueUrl(base, { what: 'Writer failed\nin the group', diagnostics: '| DS Bot | 0.1.0 |' })
  assert.equal(short.inline, true)
  const params = new URL(short.url).searchParams
  assert.equal(params.get('template'), 'bug.yml')
  assert.equal(params.get('title'), 'Writer failed')
  assert.equal(params.get('what'), 'Writer failed\nin the group')
  assert.equal(params.get('diagnostics'), '| DS Bot | 0.1.0 |')
  const long = issueUrl(base, { diagnostics: '错误'.repeat(2000) })
  assert.equal(long.inline, false)
  assert.ok(long.url.length < 7000)
  assert.match(new URL(long.url).searchParams.get('diagnostics'), /clipboard/)
  assert.equal(new URL(long.url).searchParams.has('title'), false)
  const table = '| | |\n|---|---|\n| DS Bot | 0.1.2 |\n| DSH | 0.2.0 |'
  const errors = issueUrl(base, { what: 'Writer failed', diagnostics: `${table}\n\nRecent host errors:\n${'错误'.repeat(2000)}` })
  assert.equal(errors.inline, false)
  assert.ok(errors.url.length < 7000)
  const kept = new URL(errors.url).searchParams.get('diagnostics')
  assert.ok(kept.startsWith(`${table}\n\n`))
  assert.match(kept, /clipboard: paste them below this line/)
  assert.doesNotMatch(kept, /错误/)
})

test('a browser error is noted once, repeats are counted, and clear empties the list', async () => {
  const { noteClientError, markNoted, clientErrors, clearClientErrors } = await import('../src/client/diagnostics.js')
  clearClientErrors()
  const shown = markNoted(new Error('Could not reach DSH.'))
  noteClientError('menu', shown)
  assert.equal(clientErrors().length, 0)
  const failed = new Error('HTTP 502')
  noteClientError('state', failed)
  noteClientError('menu', failed)
  noteClientError('state', new Error('HTTP 502'))
  assert.deepEqual(clientErrors().map(entry => entry.text), ['state: HTTP 502 (×2)'])
  clearClientErrors()
  assert.equal(clientErrors().length, 0)
})

test('cleanText redacts query credentials with balanced parens, IPv6 file URIs, known-root ?/# filenames, and URL-encoded short private names', () => {
  // Balanced and unbalanced parens inside query values stay part of the credential; outer wrapping `)` stays outside.
  assert.equal(
    cleanText('GET https://example.test/?token=demo(fake-tail)&v=1 and ?token=demo)fake-tail&v=1 (https://example.test/?token=abc)'),
    'GET https://example.test/?token=[hidden]&v=1 and ?token=[hidden]&v=1 (https://example.test/?token=[hidden])',
  )
  // Standalone password / API-key fields must redact `&` and `#` suffixes instead of truncating at query delimiters.
  assert.equal(
    cleanText('password: my&secret#123 api_key=abc&def#ghi https://example.test/?api_key=abc123&v=1'),
    'password: [hidden] api_key=[hidden] https://example.test/?api_key=[hidden]&v=1',
  )

  // IPv6 authority `[::1]` is NOT a redaction placeholder: the local file path MUST be redacted,
  // including when the path after `[::1]` equals a known root.
  assert.equal(
    cleanText('open file://[::1]/Users/Shared/secret.txt'),
    'open file://[path]',
  )
  assert.equal(
    cleanText('open file://[::1]/Users/Shared/work', { paths: [['/Users/Shared/work', '[workspace]']] }),
    'open file://[path]',
  )

  // Known root matching must not terminate at `?` or `#` on plain paths and leak the filename suffix,
  // even for single-segment roots like `/workspace`, while preserving host-qualified `file://` and `https://` URIs
  // (including `;`-delimited path segments) and still redacting braced roots like `{/project}`.
  const knownRootOut = cleanText(
    'read /Users/Shared/work?secret#file and /workspace?private-note#draft and {/project} and [https://example.test],/project and file://example.test/workspace?ok=1 and https://example.test/path;/workspace?ok=1',
    { paths: [['/Users/Shared/work', '[workspace]'], ['/workspace', '[workspace]'], ['/project', '[workspace]']] },
  )
  assert.equal(knownRootOut, 'read [path] and [path] and {[workspace]} and [https://example.test],[workspace] and file://[path]?ok=1 and https://example.test/path;/workspace?ok=1')
  assert.doesNotMatch(knownRootOut, /secret|private-note|draft/)

  // URL-encoded short private Bot name in a route segment is redacted even on non-private logs.
  const encodedRoute = cleanText('GET /bots/%E7%A7%98/messages and GET /bots/%e7%a7%98/status', {
    replacements: [['秘', '[private Bot]', 'name']],
  })
  assert.equal(encodedRoute, 'GET /bots/[private Bot]/messages and GET /bots/[private Bot]/status')
})

test('cleanText redacts query authorization, Bearer/Basic decoded & encoded forms, and preserves unrelated query params', () => {
  // 1. `?authorization=` opaque token and decoded/encoded Bearer & Basic tokens.
  assert.equal(
    cleanText('GET https://example.test/?authorization=OpaqueToken123&mode=preview', { home: '' }),
    'GET https://example.test/?authorization=[hidden]&mode=preview',
  )
  assert.equal(
    cleanText('GET https://example.test/?auth=Bearer secretToken123&mode=preview', { home: '' }),
    'GET https://example.test/?auth=[hidden]&mode=preview',
  )
  assert.equal(
    cleanText('GET https://example.test/?auth=Bearer secret(tail)&mode=preview (https://example.test/?auth=Basic YTox)', { home: '' }),
    'GET https://example.test/?auth=[hidden]&mode=preview (https://example.test/?auth=[hidden])',
  )
  assert.equal(
    cleanText('GET https://example.test/?auth=Bearer%20abc%2Fdefsecret&mode=preview and ?other=Bearer%20secretToken123&other2=Basic+YTox&v=1', { home: '' }),
    'GET https://example.test/?auth=[hidden]&mode=preview and ?other=Bearer%20[hidden]&other2=Basic+[hidden]&v=1',
  )
  assert.equal(
    cleanText('Authorization: Basic YTox and Authorization: Bearer secretToken123 and Authorization: Opaque&tail#frag', { home: '' }),
    'Authorization: Basic [hidden] and Authorization: Bearer [hidden] and Authorization: [hidden]',
  )
  // Idempotent on second clean pass.
  const cleanedAuth = cleanText('Authorization: Bearer secretToken123 and Authorization: Basic YTox', { home: '' })
  assert.equal(cleanText(cleanedAuth, { home: '' }), cleanedAuth)

  // 2. Non-credential query keys containing `password`/`secret` substrings must not swallow neighboring params.
  assert.equal(
    cleanText('GET https://example.test/?show_password=false&mode=preview&my.password=false&view=1', { home: '' }),
    'GET https://example.test/?show_password=false&mode=preview&my.password=false&view=1',
  )
  // Standalone credential fields still consume `&` and `#` (even `&k=v`-shaped passwords).
  assert.equal(
    cleanText('password=foo&bar=baz api_key=abc&def#ghi', { home: '' }),
    'password=[hidden] api_key=[hidden]',
  )
})

test('cleanText scrubs URL-encoded private names in query values and avoids prose over-redaction for short/generic custom model parts', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-query-model-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(console, 'error', () => {})
  const rt = host(home, {
    state: {
      bots: {
        pub: { id: 'pub', name: 'Chief', model: 'gw/chat', appliedModel: 'ai/in' },
        priv: { id: 'priv', name: '秘', private: true, model: 'deepseek/deepseek-chat' },
      },
      mainBotIds: ['pub'],
      rooms: {
        r1: { id: 'r1', name: 'Secret Council', members: ['pub', 'priv'] },
      },
    },
  })
  rt.noteFailure({
    source: 'api',
    text: 'GET /api/rooms?room=Secret%20Council&alt=Secret+Council&bot=%e7%a7%98&ok=1 failed in own chat for gw/chat and ai/in (provider=gw model=chat provider=ai model=in)',
    bot: 'Chief',
    where: 'own chat',
    provider: 'gw',
    model: 'chat',
  })
  const [entry] = await rt.diagnostics.entries()
  assert.equal(entry.where, 'own chat', 'generic custom model part `chat` must not corrupt `own chat`')
  assert.equal(entry.provider, 'custom/[hidden]')
  assert.equal(entry.model, 'custom/[hidden]')
  assert.equal(entry.text.includes('Secret%20Council'), false)
  assert.equal(entry.text.includes('Secret+Council'), false)
  assert.equal(entry.text.includes('%e7%a7%98'), false)
  assert.equal(entry.text.includes('gw/chat'), false)
  assert.equal(entry.text.includes('ai/in'), false)
  assert.match(entry.text, /\?room=\[private group\]&alt=\[private group\]&bot=\[private Bot\]&ok=1/)
  assert.match(entry.text, /failed in own chat for custom\/\[hidden\] and custom\/\[hidden\]/)
  assert.match(entry.text, /\(provider=custom\/\[hidden\] model=custom\/\[hidden\] provider=custom\/\[hidden\] model=custom\/\[hidden\]\)/)
  await rt.stop()
})

test('noteFailure deep-sanitizes arbitrary extended fields and blocks telemetry.noteError for private sources without sessionId', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-extra-fields-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(console, 'error', () => {})
  const telemetryCalls = []
  const rt = host(home, {
    telemetry: { noteError: payload => telemetryCalls.push(payload) },
    state: {
      bots: {
        pub: { id: 'pub', name: 'Chief', model: 'deepseek/deepseek-chat' },
        priv: { id: 'priv', name: 'PrivateDiary', private: true, workDir: '/private/diary' },
      },
      mainBotIds: ['pub'],
      rooms: {
        rPriv: { id: 'rPriv', name: 'Secret Council', members: ['pub', 'priv'] },
      },
      privateArchives: [
        { id: 'arch-1', name: 'OldDiary', archivePath: '/private/archives/arch-1', sessionIds: ['as-1'] },
      ],
    },
  })

  const cyclic = { label: 'PrivateDiary', url: new URL('https://u:p@example.test/?authorization=OpaqueSecret123&ok=1') }
  cyclic.self = cyclic
  const nullProto = Object.assign(Object.create(null), { secret: 'sk-abcdef123456', path: '/Users/Shared/secret.txt' })

  // 1. Private group identified ONLY via `where` (no sessionId, no bot/botId) must NOT call telemetry.noteError,
  //    and extended fields (nested objects, arrays, null-proto, URL, Error, cycles) must be sanitized before disk write.
  rt.noteFailure({
    source: 'turn',
    text: 'group turn error',
    where: 'group "Secret Council"',
    detail: 'token Bearer secretToken123 at /private/diary/note.md',
    nested: { list: ['PrivateDiary', nullProto], err: new Error('fail at /Users/Shared/key.pem'), cyclic },
  })
  // 2. Private archive identified ONLY via `where` or `archiveId` (no sessionId) must also be gated from telemetry.
  rt.noteFailure({
    source: 'host',
    text: 'archive load failed',
    where: '/private/archives/arch-1',
    archiveDetail: 'OldDiary sk-9876543210ab',
  })
  rt.noteFailure({
    source: 'host',
    text: 'archive cleanup failed',
    archiveId: 'arch-1',
  })
  // 3. Public error still reaches telemetry.noteError while its extended fields are still sanitized.
  rt.noteFailure({
    source: 'host',
    text: 'public failure',
    bot: 'Chief',
    where: 'own chat',
    extra: { raw: 'https://example.test/?authorization=PublicLeak123&ok=1' },
  })

  await rt.stop()
  assert.equal(telemetryCalls.length, 1, 'only the non-private error may reach telemetry.noteError')
  assert.equal(telemetryCalls[0].bot, 'Chief')

  const rawLog = readFileSync(join(home, 'logs', 'diagnostics.jsonl'), 'utf8')
  for (const leaked of ['PrivateDiary', 'Secret Council', 'OldDiary', 'arch-1', 'secretToken123', 'OpaqueSecret123', 'PublicLeak123', 'sk-abcdef123456', 'sk-9876543210ab', '/private/diary', '/private/archives', '/Users/Shared', 'u:p']) {
    assert.equal(rawLog.includes(leaked), false, `diagnostics.jsonl leaked: ${leaked}`)
  }
  const [first, , , fourth] = await host(home, { state: rt.state }).diagnostics.entries()
  assert.equal(first.nested.cyclic.self, '[circular]')
  assert.equal(first.nested.list[1].secret, 'sk-[hidden]')
  assert.equal(fourth.extra.raw, 'https://example.test/?authorization=[hidden]&ok=1')
})

test('cleanText and diagnostics report handle pathological Bearer/Basic and key=value inputs in linear time (ReDoS)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-redos-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(console, 'error', () => {})
  const pathological = [
    `Bearer${' '.repeat(200)}!`,
    `Basic${'\t'.repeat(200)}!`,
    `Bearer${'%20'.repeat(200)}!`,
    `Bearer${'+++ '.repeat(200)}!`,
    `authorization=Bearer${' '.repeat(200)}!`,
    `authorization=Basic${' '.repeat(200)}"`,
    `authorization=${' '.repeat(200)}Basic${' '.repeat(200)}"`,
    `Bearer${' '.repeat(200)}[hidden]`,
  ]
  const started = performance.now()
  for (const sample of pathological) cleanText(sample, { home: '' })
  const elapsed = performance.now() - started
  assert.ok(elapsed < 50, `pathological credential inputs must finish in linear time (<50ms), took ${elapsed.toFixed(1)}ms`)

  const rt = host(home, { config: { diagnosticsFile: false } })
  const reportStarted = performance.now()
  const report = await rt.diagnostics.report({
    clientErrors: pathological.map((text, index) => ({ time: index + 1, text })),
  })
  const reportElapsed = performance.now() - reportStarted
  assert.ok(reportElapsed < 100, `diagnostics.report must not stall on pathological client errors (<100ms), took ${reportElapsed.toFixed(1)}ms`)
  assert.match(report.markdown, /Recent browser errors/)
  await rt.stop()
})

test('cleanText redacts percent-encoded private names in JSON/prose and encoded custom model fragments while preserving safe prose', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-diag-encoded-names-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  t.mock.method(console, 'error', () => {})

  // Multi-char percent-encoded private names match in JSON, prose, and encoded sentences,
  // while word boundaries keep unrelated encoded words like `login%20as` or `alpha%20beta` intact.
  const jsonAndProse = cleanText(
    '{"team": "Secret%20Council", "alt": "Secret+Council", "cn": "%e7%a7%81%e5%af%86", "msg": "in%20Secret%20Council%20chat", "safe1": "login%20as", "safe2": "alpha%20beta", "math": "a+b"}',
    {
      home: '',
      replacements: [
        ['Secret Council', '[private group]', 'name'],
        ['私密', '[private Bot]', 'name'],
        ['in a', '[private group]', 'name'],
        ['a b', '[private Bot]', 'name'],
      ],
    },
  )
  assert.equal(jsonAndProse.includes('Secret%20Council'), false)
  assert.equal(jsonAndProse.includes('Secret+Council'), false)
  assert.equal(jsonAndProse.includes('%e7%a7%81%e5%af%86'), false)
  assert.match(jsonAndProse, /"team": "\[private group\]"/)
  assert.match(jsonAndProse, /"alt": "\[private group\]"/)
  assert.match(jsonAndProse, /"cn": "\[private Bot\]"/)
  assert.match(jsonAndProse, /"msg": "in%20\[private group\]%20chat"/)
  assert.match(jsonAndProse, /"safe1": "login%20as"/)
  assert.match(jsonAndProse, /"safe2": "alpha%20beta"/)
  assert.match(jsonAndProse, /"math": "a\+b"/)

  const rt = host(home, {
    state: {
      bots: {
        pub: { id: 'pub', name: 'Chief', model: 'corp-gw/internal model', appliedModel: '内部网关/私密模型' },
        pubGeneric: { id: 'pubGeneric', name: 'Helper', model: 'gw/own chat', appliedModel: 'corp/私' },
        priv: { id: 'priv', name: '秘', private: true, sessionId: 'priv-sess', model: 'deepseek/deepseek-chat' },
      },
      mainBotIds: ['pub'],
      rooms: {
        rPriv: { id: 'rPriv', name: 'Secret Council', members: ['pub', 'priv'] },
      },
    },
  })

  // 1. Strict private-source entry redacts both multi-char and 1-char percent-encoded private names in JSON/prose.
  rt.noteFailure({
    source: 'turn',
    text: '{"team": "Secret%20Council", "bot": "%E7%A7%98", "lower": "%e7%a7%98"} failed for Secret%20Council',
    bot: '秘',
    sessionId: 'priv-sess',
    where: 'group "Secret Council"',
  })
  // 2. Public entry scrubs percent-encoded custom model fragments (spaces, slashes, non-ASCII)
  //    in JSON, prose, and URLs, while keeping normal prose (`own chat`) and unrelated non-private percent words (`%E7%A7%98%E9%92%A5`) intact.
  rt.noteFailure({
    source: 'api',
    text: 'failed in own chat: {"team": "Secret%20Council", "model": "internal%20model", "alt": "internal+model", "ref1": "corp-gw%2Finternal%20model", "ref2": "corp-gw/internal%20model", "prov": "%E5%86%85%E9%83%A8%E7%BD%91%E5%85%B3", "cnModel": "%e7%a7%81%e5%af%86%e6%a8%a1%e5%9e%8b", "generic": "own%20chat", "shortCn": "%E7%A7%81"} model=own%20chat provider=%E7%A7%81 GET /models/%E7%A7%81 GET /docs/%E7%A7%98%E9%92%A5',
    bot: 'Chief',
    where: 'own chat',
  })

  const [privateEntry, publicEntry] = await rt.diagnostics.entries()
  for (const leaked of ['Secret%20Council', '%E7%A7%98', '%e7%a7%98']) {
    assert.equal(privateEntry.text.includes(leaked), false, `private entry leaked: ${leaked}`)
  }
  assert.match(privateEntry.text, /"team": "\[private group\]"/)
  assert.match(privateEntry.text, /"bot": "\[private Bot\]"/)
  assert.match(privateEntry.text, /"lower": "\[private Bot\]"/)

  assert.equal(publicEntry.where, 'own chat')
  assert.match(publicEntry.text, /^failed in own chat:/)
  for (const leaked of [
    'Secret%20Council',
    'internal%20model',
    'internal+model',
    'corp-gw%2Finternal%20model',
    'corp-gw/internal%20model',
    '%E5%86%85%E9%83%A8%E7%BD%91%E5%85%B3',
    '%e7%a7%81%e5%af%86%e6%a8%a1%e5%9e%8b',
  ]) {
    assert.equal(publicEntry.text.includes(leaked), false, `public entry leaked: ${leaked}`)
  }
  assert.match(publicEntry.text, /"model": "custom\/\[hidden\]"/)
  assert.match(publicEntry.text, /"alt": "custom\/\[hidden\]"/)
  assert.match(publicEntry.text, /"ref1": "custom\/\[hidden\]"/)
  assert.match(publicEntry.text, /"ref2": "custom\/\[hidden\]"/)
  assert.match(publicEntry.text, /"prov": "custom\/\[hidden\]"/)
  assert.match(publicEntry.text, /"cnModel": "custom\/\[hidden\]"/)
  assert.match(publicEntry.text, /model=custom\/\[hidden\]/)
  assert.match(publicEntry.text, /provider=custom\/\[hidden\]/)
  assert.match(publicEntry.text, /GET \/models\/custom\/\[hidden\]/)
  assert.match(publicEntry.text, /GET \/docs\/%E7%A7%98%E9%92%A5/, 'unrelated non-private percent-encoded word must not be corrupted by 1-char private name')

  // Second clean pass via report() must remain idempotent with no nested placeholders.
  const report = await rt.diagnostics.report()
  assert.doesNotMatch(report.markdown, /\[private \[private|custom\/\[hidden\]\/\[hidden\]/)
  await rt.stop()
})

test('entryLine suppresses persisted auth-like turn provider text while keeping 403 content policy details', () => {
  const base = { time: Date.UTC(2026, 11, 2, 10, 0, 0), level: 'error', source: 'turn', bot: 'Chief', where: 'own chat' }
  const http401 = entryLine({ ...base, code: 'HTTP_401', status: 401, text: 'invalid key sk-persisted-secret' })
  assert.doesNotMatch(http401, /sk-persisted-secret/)
  assert.match(http401, /the model call failed/)
  const unknown403 = entryLine({ ...base, code: 'UNKNOWN', status: 403, text: 'forbidden key sk-persisted-403' })
  assert.doesNotMatch(unknown403, /sk-persisted-403/)
  const policy403 = entryLine({ ...base, code: 'CONTENT_POLICY', status: 403, text: 'content_policy_violation: blocked' })
  assert.match(policy403, /content_policy_violation/)
})

test('cleanText redacts auth_token variants, nested Authorization/URL forms, and unencoded @ in URL passwords', () => {
  const input = [
    'wss://user:fake-p@ssword@relay.example.test/v1/link?auth_token=fake-live-secret&authtoken=fake-flat&auth-token=fake-hyphen&api_token=fake-apitok&bearer_token=fake-btok&private_key=fake-pkey',
    'auth_token=fake-kv-secret auth-token=fake-kv-hyphen authtoken=fake-kv-flat "private_key": "fake-json-pkey"',
    'Authorization: Bearer https://user:fake-p@ssword@relay.example.test/?auth_token=fake-nested',
    'https://proxy.example.test/err?next=wss%3A%2F%2Frelay.example.test%2Fv1%2Flink%3Fauth_token%3Dfake-enc-secret%26ok%3D1',
    '{"url": "wss://relay.example.test", "email": "alice@example.com"} wss://relay.example.test/users/bob@example.com?email=carol@example.com#dave@example.com [custom-relay]',
  ].join('\n')
  const out = cleanText(input, { home: '', replacements: [['relay', '[private Bot]', 'name']] })
  for (const leaked of [
    'fake-p@ssword', 'ssword', 'fake-live-secret', 'fake-flat', 'fake-hyphen',
    'fake-apitok', 'fake-btok', 'fake-pkey', 'fake-kv-secret', 'fake-kv-hyphen',
    'fake-kv-flat', 'fake-json-pkey', 'fake-nested', 'fake-enc-secret',
  ]) {
    assert.equal(out.includes(leaked), false, `cleanText leaked ${leaked}: ${out}`)
  }
  assert.match(out, /wss:\/\/\[hidden\]@/)
  assert.match(out, /auth_token=\[hidden\]&authtoken=\[hidden\]&auth-token=\[hidden\]/)
  assert.match(out, /Authorization: Bearer \[hidden\]/)
  assert.match(out, /%3Fauth_token%3D\[hidden\]%26ok%3D1/)
  assert.match(out, /"email": "alice@example\.com"/)
  assert.match(out, /\/users\/bob@example\.com\?email=carol@example\.com#dave@example\.com/)
  assert.match(out, /\[custom-relay\]/, 'atomic [custom-relay] placeholder must not be corrupted by private name replacement')
})

test('cleanText closes nested encoded query, encoded userinfo, query whitespace, key-value ;/)/quote/Cookie, and JWT ReDoS edge cases', () => {
  const input = [
    'https://proxy.example.test/err?u=https%3A%2F%2Fproxy.example.test%2Ferr%3Fnext%3D%3Fauth_token%3Dfake-nested-enc',
    'connect wss%3A%2F%2Fuser%3Afake-enc-pass%40relay.example.test%2Fv1%2Flink%3Ftoken%3Dfake-enc-query',
    'wss%3A%2F%2Frelay.example.test%2Fusers%2Fbob%40example.com',
    'wss://relay.example.test/v1/link?auth_token=\nfake-nl-secret&ok=1',
    'wss://relay.example.test/v1/link?auth_token =fake-sp-secret&ok=2',
    'password=abc;defgh password=ab)cd123 password=abcdef;ghijkl secret=hunter2;admin999 (password=outerParen123)',
    'token="abc123,def456" Cookie: sid=aaaaaa; sessionid=bbbbbb; tok=cccccc',
  ].join('\n')
  const out = cleanText(input, { home: '' })
  for (const leaked of [
    'fake-nested-enc', 'fake-enc-pass', 'fake-enc-query',
    'fake-nl-secret', 'fake-sp-secret',
    'abc;defgh', 'ab)cd123', 'ghijkl', 'hunter2', 'admin999', 'outerParen123',
    'abc123', 'def456', 'aaaaaa', 'bbbbbb', 'cccccc',
  ]) {
    assert.equal(out.includes(leaked), false, `cleanText leaked ${leaked}: ${out}`)
  }
  assert.match(out, /%3Fnext%3D%3Fauth_token%3D\[hidden\]/)
  assert.match(out, /wss%3A%2F%2F\[hidden\]%40relay\.example\.test%2Fv1%2Flink%3Ftoken%3D\[hidden\]/)
  assert.match(out, /wss%3A%2F%2Frelay\.example\.test%2Fusers%2Fbob%40example\.com/)
  assert.match(out, /\?auth_token=\n\[hidden\]&ok=1/)
  assert.match(out, /\?auth_token =\[hidden\]&ok=2/)
  assert.match(out, /password=\[hidden\] password=\[hidden\] password=\[hidden\] secret=\[hidden\] \(password=\[hidden\]\)/)
  assert.match(out, /token="\[hidden\]" Cookie: \[hidden\]/)

  // JWT ReDoS check on 64 KiB repeated `'eyJ-'` string (diagnostics.js must stay linear, not quadratic).
  const started = performance.now()
  cleanText('eyJ-'.repeat(16_000), { home: '' })
  const elapsed = performance.now() - started
  assert.ok(elapsed < 1000, `JWT cleanText must not backtrack quadratically (<1000ms), took ${elapsed.toFixed(1)}ms`)
})

test('cleanText redacts %XX/+ prefixed encoded userinfo, non-Bearer Authorization headers, and bracketed credentials while preserving placeholders', () => {
  const input = [
    'https://proxy.example/err?msg=dial%20wss%3A%2F%2Falice%3Asupersecret1%40relay.example%2Fv1%2Flink',
    'https://proxy.example/err?detail=target%3Dwss%3A%2F%2Falice%3Asupersecret2%40relay.example',
    'cannot_connect+wss%3A%2F%2Falice%3Asupersecret3%40relay.example',
    'Authorization: Token my_secret_token_12345 (HTTP 401)',
    'Authorization: ApiKey my_secret_98765',
    'Proxy-Authorization: Negotiate YIIFsecretblob==',
    'Proxy-Authorization: NTLM TlRMTVNTUAABAAAAB4IIog==',
    'Authorization: Digest username="alice", realm="corp", nonce="dcd98b71", response="deadbeef1234"',
    'Authorization: AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261225/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-date, Signature=fe5f80f77d5fa3beca038a248ff027d0',
    'Authorization: OAuth oauth_consumer_key="ck123", oauth_token="tok456", oauth_signature="sig789"',
    'Authorization: CustomScheme custom_secret_xyz (HTTP 403)',
    'connection failed [token=supersecret4] [password=hunter2] [x-api-key: mysecret5] ["token": "supersecret6"] ["password=hunter3"] [secret=rawsec7] [secret: spacedsec8]',
    'file://[secret:DEMO]/path;token=fileurisek9',
    'saved [secret:DEMO] [secret:name] [redacted:x] [hidden] [custom-relay]',
  ].join('\n')

  const out = cleanText(input, { home: '' })
  for (const leaked of [
    'supersecret1', 'supersecret2', 'supersecret3', 'supersecret4', 'supersecret6',
    'my_secret_token_12345', 'my_secret_98765', 'YIIFsecretblob', 'TlRMTVNTUAABAAAAB4IIog',
    'dcd98b71', 'deadbeef1234', 'AKIAIOSFODNN7EXAMPLE', 'fe5f80f77d5fa3beca038a248ff027d0',
    'ck123', 'tok456', 'sig789', 'custom_secret_xyz',
    'hunter2', 'mysecret5', 'hunter3', 'rawsec7', 'spacedsec8', 'fileurisek9',
  ]) {
    assert.equal(out.includes(leaked), false, `cleanText leaked ${leaked}:\n${out}`)
  }

  assert.match(out, /dial%20wss%3A%2F%2F\[hidden\]%40relay\.example/)
  assert.match(out, /target%3Dwss%3A%2F%2F\[hidden\]%40relay\.example/)
  assert.match(out, /cannot_connect\+wss%3A%2F%2F\[hidden\]%40relay\.example/)
  assert.match(out, /Authorization: Token \[hidden\] \(HTTP 401\)/)
  assert.match(out, /Authorization: ApiKey \[hidden\]/)
  assert.match(out, /Proxy-Authorization: Negotiate \[hidden\]/)
  assert.match(out, /Proxy-Authorization: NTLM \[hidden\]/)
  assert.match(out, /Authorization: Digest \[hidden\]/)
  assert.match(out, /Authorization: AWS4-HMAC-SHA256 \[hidden\]/)
  assert.match(out, /Authorization: OAuth \[hidden\]/)
  assert.match(out, /Authorization: \[hidden\] \(HTTP 403\)/)
  assert.match(out, /\[token=\[hidden\]\] \[password=\[hidden\]\] \[x-api-key: \[hidden\]\] \["token": "\[hidden\]"\] \["password=\[hidden\]"\] \[secret=\[hidden\]\] \[secret: \[hidden\]\]/)
  assert.match(out, /file:\/\/\[secret:DEMO\]\/path;token=\[hidden\]/)
  assert.match(out, /saved \[secret:DEMO\] \[secret:name\] \[redacted:x\] \[hidden\] \[custom-relay\]/)

  // Re-running cleanText (as report() does on stored entries) must be idempotent.
  assert.equal(cleanText(out, { home: '' }), out)
})

test('cleanText redacts CLI flag credentials and backslash-escaped JSON/quoted credentials without breaking non-flag keys or placeholders', () => {
  // 1. CLI flags (`--token=`, `--password=`, `--api-key=`, `--client-secret=`, `-password=`)
  //    are redacted while hyphenated non-flag keys (`non-secret=ok`, `123-secret=ok`) stay intact.
  const cliInput = [
    'Command failed: tool',
    '--token=mySecret123',
    '--password=hunter2',
    '--api-key=customKey999',
    '--client-secret=cliClientSec42',
    '-password=shortFlagPass',
    '--token="quoted flag secret"',
    '--password=\'single quoted pass\'',
    '--token=\\"escapedFlagSecret\\"',
    'non-secret=ok',
    '123-secret=ok',
    'my_non-token=ok',
    '--code=1006',
  ].join(' ')
  const cliOut = cleanText(cliInput, { home: '' })
  for (const leaked of [
    'mySecret123', 'hunter2', 'customKey999', 'cliClientSec42',
    'shortFlagPass', 'quoted flag secret', 'single quoted pass', 'escapedFlagSecret',
  ]) {
    assert.equal(cliOut.includes(leaked), false, `cleanText CLI flag leaked ${leaked}: ${cliOut}`)
  }
  assert.equal(
    cliOut,
    'Command failed: tool --token=[hidden] --password=[hidden] --api-key=[hidden] --client-secret=[hidden] -password=[hidden] --token="[hidden]" --password=\'[hidden]\' --token=\\"[hidden]\\" non-secret=ok 123-secret=ok my_non-token=ok --code=1006',
  )
  assert.equal(cleanText(cliOut, { home: '' }), cliOut)

  // 2. Backslash-escaped JSON (single-escaped, double-backslash, and true double-JSON-stringified)
  //    plus escaped-quote key=value and Authorization forms.
  const singleJson = JSON.stringify(JSON.stringify({
    token: 'mysecret123',
    password: 'a"b',
    api_key: 'end\\',
  }))
  const doubleJson = JSON.stringify(singleJson)
  const escapedInput = [
    '{\\"token\\":\\"mysecret123\\",\\"password\\":\\"hunter2\\",\\"api_key\\":\\"abc123456\\"}',
    '{\\\'token\\\':\\\'sqSecret1\\\',\\\'password\\\':\\\'sqPass2\\\'}',
    'token=\\"mysecret123\\" password=\\\'hunter2\\\' token=\\"abc\\\\\\\\\\" next=1',
    '{\\\\"token\\\\":\\\\"dblBsTok\\\\",\\\\"password\\\\":\\\\"dblBsPass\\\\"}',
    `str1: ${singleJson}`,
    `str2: ${doubleJson}`,
    '{\\"Authorization\\":\\"Token escAuthTok99\\",\\"Proxy-Authorization\\":\\"Digest username=\\\\\\"alice\\\\\\", response=\\\\\\"deadbeef\\\\\\"\\"}',
    '{"error": "Authorization: Digest username=\\"alice\\", realm=\\"corp\\", response=\\"deadbeef\\""}',
    '{\\"msg\\": \\"password=innerPass99\\"}',
    '{\\"token\\":\\"\\",\\"password\\":\\"afterEmpty99\\"}',
    '{"msg": "token=\\"unclosedVal", "safe": "visible"}',
    '{"msg": "Authorization: Bearer "}',
    'saved [secret:DEMO] [secret:name] [redacted:x] [hidden] [custom-relay]',
  ].join('\n')
  const escapedOut = cleanText(escapedInput, { home: '', maxLength: 8192 })
  for (const leaked of [
    'mysecret123', 'hunter2', 'abc123456', 'sqSecret1', 'sqPass2',
    'dblBsTok', 'dblBsPass', 'escAuthTok99', 'alice', 'deadbeef',
    'innerPass99', 'afterEmpty99', 'unclosedVal', 'a\\"b', 'end\\\\',
  ]) {
    assert.equal(escapedOut.includes(leaked), false, `cleanText escaped credential leaked ${leaked}:\n${escapedOut}`)
  }
  assert.ok(escapedOut.includes('{\\"token\\":\\"[hidden]\\",\\"password\\":\\"[hidden]\\",\\"api_key\\":\\"[hidden]\\"}'), escapedOut)
  assert.ok(escapedOut.includes('{\\\'token\\\':\\\'[hidden]\\\',\\\'password\\\':\\\'[hidden]\\\'}'), escapedOut)
  assert.ok(escapedOut.includes('token=\\"[hidden]\\" password=\\\'[hidden]\\\' token=\\"[hidden]\\" next=1'), escapedOut)
  assert.ok(escapedOut.includes('{\\\\"token\\\\":\\\\"[hidden]\\\\",\\\\"password\\\\":\\\\"[hidden]\\\\"}'), escapedOut)
  assert.ok(escapedOut.includes('str1: "{\\"token\\":\\"[hidden]\\",\\"password\\":\\"[hidden]\\",\\"api_key\\":\\"[hidden]\\"}"'), escapedOut)
  assert.ok(escapedOut.includes('str2: "\\"{\\\\\\"token\\\\\\":\\\\\\"[hidden]\\\\\\",\\\\\\"password\\\\\\":\\\\\\"[hidden]\\\\\\",\\\\\\"api_key\\\\\\":\\\\\\"[hidden]\\\\\\"}\\""'), escapedOut)
  assert.ok(escapedOut.includes('{\\"Authorization\\":\\"Token [hidden]\\",\\"Proxy-Authorization\\":\\"Digest [hidden]\\"}'), escapedOut)
  assert.ok(escapedOut.includes('{"error": "Authorization: Digest [hidden]"}'), escapedOut)
  assert.ok(escapedOut.includes('{\\"msg\\": \\"password=[hidden]\\"}'), escapedOut)
  assert.ok(escapedOut.includes('{\\"token\\":\\"\\",\\"password\\":\\"[hidden]\\"}'), escapedOut)
  assert.ok(escapedOut.includes('{"msg": "token=\\"[hidden]", "safe": "visible"}'), escapedOut)
  assert.ok(escapedOut.includes('{"msg": "Authorization: [hidden] "}'), escapedOut)
  assert.ok(escapedOut.includes('saved [secret:DEMO] [secret:name] [redacted:x] [hidden] [custom-relay]'), escapedOut)
  assert.equal(cleanText(escapedOut, { home: '', maxLength: 8192 }), escapedOut)

  // 3. Linear-time ReDoS check for pathological backslash/escaped-quote sequences.
  const started = performance.now()
  cleanText(`token=\\"${'a\\\\\\"'.repeat(8_000)}`, { home: '' })
  cleanText(`${'\\\\\\'.repeat(8_000)}token=ok`, { home: '' })
  const elapsed = performance.now() - started
  assert.ok(elapsed < 100, `escaped-quote cleanText must finish in linear time (<100ms), took ${elapsed.toFixed(1)}ms`)
})

test('cleanText closes keySpans punctuation/entity bypasses and percent-encoded key=value boundaries', () => {
  // 1. HTML entities (&amp; / %26amp%3B), punctuation delimiters (;, :, ,, /), and # prose
  //    must never poison keySpans or bypass redaction.
  const p1Cases = [
    [
      'https://relay.example.com/v1/link?a=1&amp;token=supersecret123',
      ['supersecret123'],
      'https://relay.example.com/v1/link?a=1&amp;token=[hidden]',
    ],
    [
      'https://relay.example.com/v1/link?a=1&amp;api_key=my_secret_key',
      ['my_secret_key'],
      'https://relay.example.com/v1/link?a=1&amp;api_key=[hidden]',
    ],
    [
      'https://relay.example.com/v1/link?a=1&amp;key=supersecret123',
      ['supersecret123'],
      'https://relay.example.com/v1/link?a=1&amp;key=[hidden]',
    ],
    [
      'https://relay.example.com/v1/link?a=1&amp;auth=supersecret123',
      ['supersecret123'],
      'https://relay.example.com/v1/link?a=1&amp;auth=[hidden]',
    ],
    [
      'https://relay.example.com/v1/link?a=1&AMP;token=upperAmpTok&AMP;key=upperAmpKey&AMP;ok=1',
      ['upperAmpTok', 'upperAmpKey'],
      'https://relay.example.com/v1/link?a=1&AMP;token=[hidden]&AMP;key=[hidden]&AMP;ok=1',
    ],
    [
      'https://relay.example.com/v1/link?a=1;access_token=supersecret123',
      ['supersecret123'],
      'https://relay.example.com/v1/link?a=1;access_token=[hidden]',
    ],
    [
      'https://relay.example.com/v1/link?a=1&foo;access_token=semiPoison123',
      ['semiPoison123'],
      'https://relay.example.com/v1/link?a=1&foo;access_token=[hidden]',
    ],
    [
      'https://relay.example.com/v1/link#v1/token=supersecret123',
      ['supersecret123'],
      'https://relay.example.com/v1/link#v1/token=[hidden]',
    ],
    [
      'upstream error #502:password=hunter2',
      ['hunter2'],
      'upstream error #502:password=[hidden]',
    ],
    [
      'retry #3,token=supersecret123',
      ['supersecret123'],
      'retry #3,token=[hidden]',
    ],
    [
      'JSON {"a":"#1","token":"supersecret123"}',
      ['supersecret123'],
      'JSON {"a":"#1","token":"[hidden]"}',
    ],
    [
      'upstream error #502.password=dotPass123 and ?a=1&foo!token=bangTok123 and ?foo%20token=pctKeyTok123',
      ['dotPass123', 'bangTok123', 'pctKeyTok123'],
      'upstream error #502.password=[hidden] and ?a=1&foo!token=[hidden] and ?foo%20token=[hidden]',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fa%3D1%26amp%3Btoken%3DencAmpTok%26AMP%3Bkey%3DencAmpKey%26amp;auth%3DmixAmpAuth%26amp%3Bnext%3D1',
      ['encAmpTok', 'encAmpKey', 'mixAmpAuth'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fa%3D1%26amp%3Btoken%3D[hidden]%26AMP%3Bkey%3D[hidden]%26amp;auth%3D[hidden]%26amp%3Bnext%3D1',
    ],
    [
      'https://relay.example.com/v1/link?a=1&amp;token=  &amp;ok=1',
      [],
      'https://relay.example.com/v1/link?a=1&amp;token=  &amp;ok=1',
    ],
    [
      'https://relay.example.com/v1/link?foo=1&bar=2&public_key=ok&show_password=false&my.password=false&amp;my.password=false&amp;public_key=ok',
      [],
      'https://relay.example.com/v1/link?foo=1&bar=2&public_key=ok&show_password=false&my.password=false&amp;my.password=false&amp;public_key=ok',
    ],
  ]
  for (const [input, forbidden, expected] of p1Cases) {
    const out = cleanText(input, { home: '' })
    for (const secret of forbidden) {
      assert.equal(out.includes(secret), false, `cleanText P1 leaked ${secret}: ${out}`)
    }
    assert.equal(out, expected)
    assert.equal(cleanText(out, { home: '' }), expected)
  }

  // Redacted `&amp;x-api-key=[hidden]` remains atomic during private-name replacement.
  assert.equal(
    cleanText('https://relay.example.com/v1/link?a=1&amp;x-api-key=secret123', {
      home: '',
      replacements: [['api', '[private Bot]', 'name']],
    }),
    'https://relay.example.com/v1/link?a=1&amp;x-api-key=[hidden]',
  )

  // 2. Percent-encoded whitespace and delimiter escapes act as valid left boundaries for KEY_VALUE_CANDIDATE_RE.
  const pctDelims = ['%20', '%09', '%0A', '%0a', '%0D', '%0d', '%3F', '%3f', '%26', '%23', '%3B', '%3b', '%2C', '%2c', '%22', '%27', '%3A', '%3a']
  for (const delim of pctDelims) {
    const sample = `err${delim}token=pctSecret_${delim.slice(1)}`
    const out = cleanText(sample, { home: '' })
    assert.equal(out.includes('pctSecret_'), false, `cleanText leaked after ${delim}: ${out}`)
    assert.equal(out, `err${delim}token=[hidden]`)
    assert.equal(cleanText(out, { home: '' }), out)
  }

  const p2Cases = [
    [
      'https://relay.example.com/err?msg=failed%20token=supersecret123',
      ['supersecret123'],
      'https://relay.example.com/err?msg=failed%20token=[hidden]',
    ],
    [
      'next=wss%3A%2F%2Frelay.example.com%3Ftoken=supersecret123',
      ['supersecret123'],
      'next=wss%3A%2F%2Frelay.example.com%3Ftoken=[hidden]',
    ],
    [
      'cmd%20-password=hunter2 err%20code=1006 err%20non-secret=ok err%20public_key=ok err%20show_token=false',
      ['hunter2'],
      'cmd%20-password=[hidden] err%20code=1006 err%20non-secret=ok err%20public_key=ok err%20show_token=false',
    ],
  ]
  for (const [input, forbidden, expected] of p2Cases) {
    const out = cleanText(input, { home: '' })
    for (const secret of forbidden) {
      assert.equal(out.includes(secret), false, `cleanText P2-1 leaked ${secret}: ${out}`)
    }
    assert.equal(out, expected)
    assert.equal(cleanText(out, { home: '' }), expected)
  }

  // 3. Horizontal whitespace (including NBSP) around `:`/`=` prevents empty multiline headers
  //    from consuming the next line's header name while still redacting NBSP & Bearer values.
  const wsCases = [
    ['Authorization:\r\nX-Api-Key: supersecret123', ['supersecret123'], 'Authorization:\r\nX-Api-Key: [hidden]'],
    ['Authorization: X-Api-Key: supersecret123', ['supersecret123'], 'Authorization: X-Api-Key: [hidden]'],
    ['token:\nX-Auth-Token: supersecret123', ['supersecret123'], 'token:\nX-Auth-Token: [hidden]'],
    ['Authorization:\r\nX-Api-Key:supersecret123', ['supersecret123'], 'Authorization:\r\nX-Api-Key:[hidden]'],
    ['token:\u00A0nbspSecret789', ['nbspSecret789'], 'token:\u00A0[hidden]'],
    ['Authorization:\n  Bearer mlBearerTok', ['mlBearerTok'], 'Authorization:\n  Bearer [hidden]'],
    ['Authorization: Bearer\u00A0nbspBearerTok', ['nbspBearerTok'], 'Authorization: Bearer\u00A0[hidden]'],
    ['Authorization: Token\u00A0nbspTokenScheme', ['nbspTokenScheme'], 'Authorization: Token\u00A0[hidden]'],
    ['[secret:a[secret:b] token=afterNestedSecret', ['afterNestedSecret'], '[secret:[hidden] token=[hidden]'],
    ['prefix [foo[secret:DEMO] [redacted:x] token=afterNestedSecret', ['afterNestedSecret'], 'prefix [foo[secret:DEMO] [redacted:x] token=[hidden]'],
  ]
  for (const [input, forbidden, expected] of wsCases) {
    const out = cleanText(input, { home: '' })
    for (const secret of forbidden) {
      assert.equal(out.includes(secret), false, `cleanText whitespace case leaked ${secret}: ${out}`)
    }
    assert.equal(out, expected)
    assert.equal(cleanText(out, { home: '' }), expected)
  }

  // 4. Linear-time ReDoS check for percent escapes, HTML entities, whitespace, and nested unclosed placeholder brackets.
  const started = performance.now()
  cleanText(`${'%20'.repeat(16_000)}token=ok`, { home: '' })
  cleanText(`${'%20-'.repeat(16_000)}token=ok`, { home: '' })
  cleanText(`${'&amp;'.repeat(8_000)}token=ok`, { home: '' })
  cleanText(`${'a'.repeat(40)}${'\n'.repeat(16_000)}`, { home: '' })
  cleanText(`token${'\u00A0'.repeat(16_000)}!`, { home: '' })
  const nestedSecretOut = cleanText(`${'[secret:'.repeat(10_000)} token=unclosedBracketSecret`, { home: '', maxLength: 200_000 })
  const nestedRedactedOut = cleanText(`${'[redacted:'.repeat(10_000)} password=unclosedRedactedPass`, { home: '', maxLength: 200_000 })
  const elapsed = performance.now() - started
  assert.ok(elapsed < 200, `percent/entity/placeholder cleanText must finish in linear time (<200ms), took ${elapsed.toFixed(1)}ms`)
  assert.equal(nestedSecretOut.includes('unclosedBracketSecret'), false)
  assert.equal(nestedRedactedOut.includes('unclosedRedactedPass'), false)
  assert.ok(nestedSecretOut.endsWith(' token=[hidden]'))
  assert.ok(nestedRedactedOut.endsWith(' password=[hidden]'))
})

test('cleanText redacts multi-param auth schemes and quoted Bearer/Basic values in raw and percent-encoded query/fragment params', () => {
  const cases = [
    [
      'https://relay.example.com/v1/link?authorization=Digest username="alice", realm="corp", nonce="dcd98b71", uri="/v1/link", response="deadbeef123456"&ok=1',
      ['alice', 'dcd98b71', 'deadbeef123456'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=Digest username=alice, response=deadbeef123456&ok=1',
      ['alice', 'deadbeef123456'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=OAuth oauth_consumer_key="ck123", oauth_token="tok456", oauth_signature="sig789"&ok=1',
      ['ck123', 'tok456', 'sig789'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=Hawk id="dh37fgj492je", ts="1353832234", nonce="j4h3g2", mac="6R4rV5iE="&ok=1',
      ['dh37fgj492je', 'j4h3g2', '6R4rV5iE'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261225/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-date, Signature=fe5f80f77d5fa3beca038a248ff027d0&ok=1',
      ['AKIAIOSFODNN7EXAMPLE', 'aws4_request', 'fe5f80f77d5fa3beca038a248ff027d0'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=Bearer "MY_SECRET_TOKEN"&ok=1',
      ['MY_SECRET_TOKEN'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?token=Bearer "MY_SECRET_TOKEN"&auth=Basic \'YTox\'&ok=1',
      ['MY_SECRET_TOKEN', 'YTox'],
      'https://relay.example.com/v1/link?token=[hidden]&auth=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=Bearer+"PLUS_QUOTED_TOK"&proxy_authorization=Token "TOK_SCHEME_VAL"&amp;ok=1',
      ['PLUS_QUOTED_TOK', 'TOK_SCHEME_VAL'],
      'https://relay.example.com/v1/link?authorization=[hidden]&proxy_authorization=[hidden]&amp;ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=Bearer "unclosed_secret&ok=1',
      ['unclosed_secret'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link#authorization=Digest username="alice", response="fragbeef99"',
      ['alice', 'fragbeef99'],
      'https://relay.example.com/v1/link#authorization=[hidden]',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3DDigest%20username%3Dalice%2C%20response%3Ddeadbeef123456%26ok%3D1',
      ['alice', 'deadbeef123456'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3D[hidden]%26ok%3D1',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3DDigest%20username%3D%22alice%22%2C%20response%3D%22deadbeef123456%22%26ok%3D1',
      ['alice', 'deadbeef123456'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3D[hidden]%26ok%3D1',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3DOAuth%20oauth_consumer_key%3D%22ck123%22%2C%20oauth_token%3D%22tok456%22%2C%20oauth_signature%3D%22sig789%22%26ok%3D1',
      ['ck123', 'tok456', 'sig789'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3D[hidden]%26ok%3D1',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3DHawk%20id%3D%22dh37fgj492je%22%2C%20mac%3D%226R4rV5iE%3D%22%26ok%3D1',
      ['dh37fgj492je', '6R4rV5iE'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3D[hidden]%26ok%3D1',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3DAWS4-HMAC-SHA256%20Credential%3DAKIAIOSFODNN7EXAMPLE%2F20261225%2Fus-east-1%2Fs3%2Faws4_request%2C%20SignedHeaders%3Dhost%3Bx-amz-date%2C%20Signature%3Dfe5f80f77d5fa3beca038a248ff027d0%26ok%3D1',
      ['AKIAIOSFODNN7EXAMPLE', 'aws4_request', 'fe5f80f77d5fa3beca038a248ff027d0'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3D[hidden]%26ok%3D1',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3DBearer%20%22ENC_BEARER_TOK%22%26token%3DBasic%20%27ENC_BASIC_TOK%27%26amp%3Bok%3D1',
      ['ENC_BEARER_TOK', 'ENC_BASIC_TOK'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3D[hidden]%26token%3D[hidden]%26amp%3Bok%3D1',
    ],
    [
      '{"url": "https://relay.example.com/v1/link?authorization=Bearer ", "safe": "visible"}',
      [],
      '{"url": "https://relay.example.com/v1/link?authorization=[hidden] ", "safe": "visible"}',
    ],
  ]

  for (const [input, forbidden, expected] of cases) {
    const out = cleanText(input, { home: '' })
    for (const secret of forbidden) {
      assert.equal(out.includes(secret), false, `cleanText query auth leaked ${secret}: ${out}`)
    }
    assert.equal(out, expected)
    assert.equal(cleanText(out, { home: '' }), expected)
  }

  // Linear-time ReDoS check for repeated unclosed quoted query auth params.
  const started = performance.now()
  cleanText(`${'?authorization=Bearer "a&'.repeat(5_000)}ok=1`, { home: '' })
  cleanText(`${'%3Fauthorization%3DDigest%20u%3D%22a%26'.repeat(5_000)}ok%3D1`, { home: '' })
  const elapsed = performance.now() - started
  assert.ok(elapsed < 150, `query auth cleanText must finish in linear time (<150ms), took ${elapsed.toFixed(1)}ms`)
})

test('cleanText redacts quoted cookies, prevents empty-header bleed, and redacts quoted query/fragment values', () => {
  const cases = [
    [
      'Cookie: sid="super_secret_session_id"; csrf=tok456',
      ['super_secret_session_id', 'tok456'],
      'Cookie: [hidden]',
    ],
    [
      'Set-Cookie: session="super_secret_session_id"; HttpOnly; Path=/',
      ['super_secret_session_id'],
      'Set-Cookie: [hidden]; HttpOnly; Path=/',
    ],
    [
      'Cookie: a=1; sid="secret1"; csrf="secret2"',
      ['secret1', 'secret2'],
      'Cookie: [hidden]',
    ],
    [
      '{"msg": "Cookie: sid=\\"escSecret\\"; csrf=tok789"}',
      ['escSecret', 'tok789'],
      '{"msg": "Cookie: [hidden]"}',
    ],
    [
      'Cookie: sid="unclosedSecret; csrf=tok999',
      ['unclosedSecret', 'tok999'],
      'Cookie: [hidden]',
    ],
    [
      'Cookie: sid=""; csrf=tok000',
      ['tok000'],
      'Cookie: [hidden]',
    ],
    [
      '{"msg": "Cookie: sid="}',
      [],
      '{"msg": "Cookie: [hidden]"}',
    ],
    [
      'Authorization:\r\nX-Api-Key: supersecret123',
      ['supersecret123'],
      'Authorization:\r\nX-Api-Key: [hidden]',
    ],
    [
      'Authorization: X-Api-Key: supersecret123',
      ['supersecret123'],
      'Authorization: X-Api-Key: [hidden]',
    ],
    [
      'token:\nX-Auth-Token: supersecret123',
      ['supersecret123'],
      'token:\nX-Auth-Token: [hidden]',
    ],
    [
      'Authorization: Token: supersecret123',
      ['supersecret123'],
      'Authorization: Token: [hidden]',
    ],
    [
      'Authorization: Host: example.com',
      [],
      'Authorization: Host: example.com',
    ],
    [
      'password: foo: bar',
      ['foo', 'bar'],
      'password: [hidden]',
    ],
    [
      'token: env: abcdef123456',
      ['env', 'abcdef123456'],
      'token: [hidden]',
    ],
    [
      'x-api-key: prod: secret98765',
      ['prod', 'secret98765'],
      'x-api-key: [hidden]',
    ],
    [
      'secret: myval:',
      ['myval'],
      'secret: [hidden]',
    ],
    [
      'secret: myval: (HTTP 401)',
      ['myval'],
      'secret: [hidden] (HTTP 401)',
    ],
    [
      'https://example.com/ws?token="supersecret123"',
      ['supersecret123'],
      'https://example.com/ws?token=[hidden]',
    ],
    [
      'GET /ws?password=\'my_secret\'&ok=1',
      ['my_secret'],
      'GET /ws?password=[hidden]&ok=1',
    ],
    [
      'GET /ws#token="fragSecret"',
      ['fragSecret'],
      'GET /ws#token=[hidden]',
    ],
    [
      '{"url": "https://example.com/ws?token=\\"escQuerySec\\"&ok=1"}',
      ['escQuerySec'],
      '{"url": "https://example.com/ws?token=[hidden]&ok=1"}',
    ],
    [
      '{"url": "https://example.com/ws?token=", "safe": "visible"}',
      [],
      '{"url": "https://example.com/ws?token=", "safe": "visible"}',
    ],
    [
      '{"url": "https://example.com/ws?a=1&amp;token=", "safe": "visible"}',
      [],
      '{"url": "https://example.com/ws?a=1&amp;token=", "safe": "visible"}',
    ],
    [
      'next=https%3A%2F%2Fexample.com%2Fws%3Ftoken%3D%22encQuotedSec%22%26ok%3D1',
      ['encQuotedSec'],
      'next=https%3A%2F%2Fexample.com%2Fws%3Ftoken%3D[hidden]%26ok%3D1',
    ],
  ]

  for (const [input, forbidden, expected] of cases) {
    const out = cleanText(input, { home: '' })
    for (const secret of forbidden) {
      assert.equal(out.includes(secret), false, `cleanText cookie/header/query case leaked ${secret}: ${out}`)
    }
    assert.equal(out, expected)
    assert.equal(cleanText(out, { home: '' }), expected)
  }

  // Linear-time ReDoS check for repeated quoted cookies.
  const started = performance.now()
  cleanText(`${'Cookie: a="x; b=1\n'.repeat(5_000)}`, { home: '' })
  const elapsed = performance.now() - started
  assert.ok(elapsed < 150, `quoted cookie cleanText must finish in linear time (<150ms), took ${elapsed.toFixed(1)}ms`)
})

test('cleanText redacts nested quoted credential assignments with quote-tracked safety and link parity', () => {
  const jsonEscaped = JSON.stringify({ msg: 'password: token="SECRET"' })
  const doubleEscaped = JSON.stringify({ msg: 'Authorization: key="alpha \\"beta\\" gamma"' })
  const cases = [
    // Core nested quoted assignments (e4b6c3423 baseline)
    ['password: token="SUPER_SECRET"', ['SUPER_SECRET'], 'password: [hidden]'],
    ["password: token='SUPER_SECRET'", ['SUPER_SECRET'], 'password: [hidden]'],
    ['Authorization: key="a \\"b\\" c"', ['"b"'], 'Authorization: [hidden]'],
    ['Authorization: key="alpha \\"beta\\" gamma"', ['alpha', 'beta', 'gamma'], 'Authorization: [hidden]'],
    ['password: a=1 token="SECRET"', ['SECRET'], 'password: [hidden] token="[hidden]"'],
    ['secret: foo="bar" baz="qux"', ['bar'], 'secret: [hidden] baz="qux"'],
    ['password: token="unclosed', ['unclosed'], 'password: [hidden]'],
    ['password: token="SECRET", status=500', ['SECRET'], 'password: [hidden], status=500'],
    ['password: token="SECRET" code=4000', ['SECRET'], 'password: [hidden] code=4000'],
    ['password: token="SECRET" status=500', ['SECRET'], 'password: [hidden] status=500'],
    ['password: token = "SECRET"', ['SECRET'], 'password: [hidden]'],
    ['password: foo:"bar"', ['bar'], 'password: [hidden]'],
    [jsonEscaped, ['SECRET'], '{"msg":"password: [hidden]"}'],
    [doubleEscaped, ['alpha', 'beta', 'gamma'], '{"msg":"Authorization: [hidden]"}'],
    ['{"msg":"password: token=","api_key":"SUPER_SECRET"}', ['SUPER_SECRET'], '{"msg":"password: [hidden]","api_key":"[hidden]"}'],
    ['{"header":"Cookie: a=","api_key":"COOKIE_SECRET"}', ['COOKIE_SECRET'], '{"header":"Cookie: [hidden]","api_key":"[hidden]"}'],
    [
      JSON.stringify({ outer: JSON.stringify({ msg: 'password: token=', api_key: 'SUPER_SECRET' }) }),
      ['SUPER_SECRET'],
      JSON.stringify({ outer: JSON.stringify({ msg: 'password: [hidden]', api_key: '[hidden]' }) }),
    ],
    ['error="password: token=" secret="MY_RAW_SECRET"', ['MY_RAW_SECRET'], 'error="password: [hidden]" secret="[hidden]"'],
    ['password: env: token="SECRET"', ['SECRET'], 'password: [hidden]'],
    ['password: bearer token="SECRET"', ['SECRET'], 'password: bearer [hidden]'],
    ['password: env: foo="SECRET"', ['SECRET'], 'password: [hidden]'],
    ['password: auth.token="SECRET"', ['SECRET'], 'password: [hidden]'],
    ['password: env: token="SECRET", status=500', ['SECRET'], 'password: [hidden], status=500'],
    ['password: bearer token="SECRET" code=4000', ['SECRET'], 'password: bearer [hidden] code=4000'],
    ['Authorization: bearer token="SECRET"', ['SECRET'], 'Authorization: bearer [hidden]'],
    ['bearer token="SECRET"', ['SECRET'], 'bearer [hidden]'],
    ['{"error":"Upstream rejected Basic Ym9iOnNlY3JldDE="}', ['Ym9iOnNlY3JldDE='], '{"error":"Upstream rejected Basic [hidden]"}'],
    ["detail='Bearer AbCdEfGh1234567='", ['AbCdEfGh1234567='], "detail='Bearer [hidden]'"],
    [JSON.stringify({ msg: 'Authorization: bearer token="SECRET"' }), ['SECRET'], JSON.stringify({ msg: 'Authorization: bearer [hidden]' })],
    [JSON.stringify({ msg: 'password: bearer token="SECRET"' }), ['SECRET'], JSON.stringify({ msg: 'password: bearer [hidden]' })],
    [JSON.stringify({ msg: 'bearer token="SECRET"' }), ['SECRET'], JSON.stringify({ msg: 'bearer [hidden]' })],
    ['Authorization: Bearer token:"SECRET"', ['SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Token key:"SECRET"', ['SECRET'], 'Authorization: Token [hidden]'],
    ['Authorization: CustomScheme key:"SECRET"', ['SECRET'], 'Authorization: [hidden]'],
    [JSON.stringify({ msg: 'password: token=" SECRET"' }), ['SECRET'], JSON.stringify({ msg: 'password: [hidden]' })],
    ['password: Bearer foo=" SECRET"', ['SECRET'], 'password: Bearer [hidden]'],
    [JSON.stringify({ msg: 'password: token=",SECRET"' }), ['SECRET'], JSON.stringify({ msg: 'password: [hidden]' })],
    ['Bearer foo="bar" secret', ['bar'], 'Bearer [hidden] secret'],
    ['Bearer key="SUPER_SECRET"', ['SUPER_SECRET'], 'Bearer [hidden]'],
    ['Basic user="alice:SUPER_SECRET"', ['alice:SUPER_SECRET'], 'Basic [hidden]'],
    ['{\n  "msg": "password: token=",\n  "api_key": "SUPER_SECRET"\n}', ['SUPER_SECRET'], '{\n  "msg": "password: [hidden]",\n  "api_key": "[hidden]"\n}'],
    ['non-credential detail="foo" and status=500', [], 'non-credential detail="foo" and status=500'],
    // Enclosing-quote & left-truncated JSON safety
    ['["Basic Ym9iOnNlY3JldDE=", 502, "Bad Gateway"]', ['Ym9iOnNlY3JldDE='], '["Basic [hidden]", 502, "Bad Gateway"]'],
    ['Failed "Basic Ym9iOnNlY3JldDE=" on "X-Api-Key: MY_SECRET_KEY"', ['Ym9iOnNlY3JldDE=', 'MY_SECRET_KEY'], 'Failed "Basic [hidden]" on "X-Api-Key: [hidden]"'],
    ['Failed "password: token=" for "Authorization: Token SUPER_SECRET"', ['SUPER_SECRET'], 'Failed "password: [hidden]" for "Authorization: Token [hidden]"'],
    ['{"msg":"Failed \\"Basic Ym9iOnNlY3JldDE=\\" on \\"X-Api-Key: MY_SECRET_KEY\\""}', ['Ym9iOnNlY3JldDE=', 'MY_SECRET_KEY'], '{"msg":"Failed \\"Basic [hidden]\\" on \\"X-Api-Key: [hidden]\\""}'],
    [
      JSON.stringify({ outer: JSON.stringify({ msg: 'password: token="SECRET"' }) }),
      ['SECRET'],
      JSON.stringify({ outer: JSON.stringify({ msg: 'password: [hidden]' }) }),
    ],
    ['...password: token=", 502, "api_key":"SECRET"}', ['SECRET'], '...password: [hidden]", 502, "api_key":"[hidden]"}'],
    ['{"msg":"Bearer id=\\"k1\\", bad=","api_key":"SECRET"}', ['k1', 'SECRET'], '{"msg":"Bearer [hidden], bad=","api_key":"[hidden]"}'],
    ['{"msg": "password: a=\\\\\\"unclosed", "b": "password: c=\\\\\\"SECRET\\\\\\""}', ['SECRET'], '{"msg": "password: [hidden]", "b": "password: [hidden]"}'],
    // Apostrophe & Python raw/format string prefix safety
    ["don't log password: token='SECRET'", ['SECRET'], "don't log password: [hidden]"],
    ["users' password: token='SECRET'", ['SECRET'], "users' password: [hidden]"],
    ["r'password: token='", [], "r'password: [hidden]'"],
    ["rb'password: token=' api_key='SECRET'", ['SECRET'], "rb'password: [hidden]' api_key='[hidden]'"],
    // Multi-param Bearer/Basic continuations
    ['Bearer id="k1", sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Bearer [hidden]'],
    ['Authorization: Bearer id="k1", sig=MY_SECRET', ['k1', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer id="k1", sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Bearer token="SECRET", status=500', ['SECRET'], 'Bearer [hidden], status=500'],
    ['Bearer%20id="k1",%20sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Bearer%20[hidden]'],
    ['Bearer+id="k1",+sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Bearer+[hidden]'],
    ['https://example.com/?x=Bearer+id="k1",+sig=MY_SECRET&ok=1', ['k1', 'MY_SECRET'], 'https://example.com/?x=Bearer+[hidden]&ok=1'],
    // Multiline quote-stack reset parity
    ['Failed: "oops\npassword: token="SECRET"', ['SECRET'], 'Failed: "oops\npassword: [hidden]'],
    ['password: token="unclosed\nfoo="bar"', ['unclosed'], 'password: [hidden]\nfoo="bar"'],
    ['error="unclosed\nBearer token="SECRET"', ['SECRET'], 'error="unclosed\nBearer [hidden]'],
    // Non-backtracking long gap
    [`password: token=",${'1'.repeat(60)}!"`, ['111111'], 'password: [hidden]'],
    // Base64 `=` / trailing `:` secrets & left-truncated assignment gap safety
    [`password: token="${'Ym9iOnNlY3JldDE='}"`, ['Ym9iOnNlY3JldDE='], 'password: [hidden]'],
    ['password: token="YWJjZGVmZ2g="', ['YWJjZGVmZ2g='], 'password: [hidden]'],
    ['Basic creds="YWxpY2U6cGFzczE="', ['YWxpY2U6cGFzczE='], 'Basic [hidden]'],
    [`Authorization: Bearer token="${'YWxpY2U6cGFzczE='}"`, ['YWxpY2U6cGFzczE='], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer id="k1", sig="Ym9iOnNlY3JldDE="', ['k1', 'Ym9iOnNlY3JldDE='], 'Authorization: Bearer [hidden]'],
    [`Bearer token="${'AbCdEfGh1234567='}"`, ['AbCdEfGh1234567='], 'Bearer [hidden]'],
    ['{"msg":"Bearer token=\\"YWJjZGVmZ2g=\\""}', ['YWJjZGVmZ2g='], '{"msg":"Bearer [hidden]"}'],
    ['password: token="prefix:"', ['prefix:'], 'password: [hidden]'],
    ['...password: token=" secret="MY_RAW_SECRET"', ['MY_RAW_SECRET'], '...password: [hidden]" secret="[hidden]"'],
    ['...password: token=",api_key="SECRET"', ['SECRET'], '...password: [hidden]",api_key="[hidden]"'],
    // Multiline enclosing-quote safety (link flattens newlines upfront via stripControlChars)
    ['Failed "password: token=\n" and "api_key": "SUPER_SECRET"', ['SUPER_SECRET'], 'Failed "password: [hidden]\n" and "api_key": "[hidden]"'],
    ['Failed "Bearer token=\n" and "api_key": "SUPER_SECRET"', ['SUPER_SECRET'], 'Failed "Bearer [hidden]\n" and "api_key": "[hidden]"'],
    // Single-quoted string containing unclosed double quote before closing single quote
    ['err=\'unexpected " in header\' password: token=\'SUPER_SECRET\'', ['SUPER_SECRET'], 'err=\'unexpected " in header\' password: [hidden]'],
    ['err=\'unexpected " in header\' Bearer key=\'SUPER_SECRET\'', ['SUPER_SECRET'], 'err=\'unexpected " in header\' Bearer [hidden]'],
    ['{"err": "msg=\'unexpected \\" in header\' password: token=\'SUPER_SECRET\'"}', ['SUPER_SECRET'], '{"err": "msg=\'unexpected \\" in header\' password: [hidden]"}'],
    // Enclosing frames of other quote kinds/depths must bound nested scans
    ['{"msg":"password: token=\'","raw":"api_key=\'SUPER_SECRET\'"}', ['SUPER_SECRET'], '{"msg":"password: [hidden]\'","raw":"api_key=\'[hidden]\'"}'],
    ['msg=\'password: token="\' api_key="SUPER_SECRET"', ['SUPER_SECRET'], 'msg=\'password: [hidden]"\' api_key="[hidden]"'],
    ['{"msg":"Bearer token=\'","raw":"api_key=\'SUPER_SECRET\'"}', ['SUPER_SECRET'], '{"msg":"Bearer [hidden]\'","raw":"api_key=\'[hidden]\'"}'],
    ['err=\'password: token=\\"\' api_key=\\"SUPER_SECRET\\"', ['SUPER_SECRET'], 'err=\'password: [hidden]\\"\' api_key=\\"[hidden]\\"'],
    ['{"msg":"password: token=\\"","api_key":"SUPER_SECRET"}', ['SUPER_SECRET'], '{"msg":"password: [hidden]\\"","api_key":"[hidden]"}'],
    ['{"msg":"password: token=\'SUPER_SECRET\'"}', ['SUPER_SECRET'], '{"msg":"password: [hidden]"}'],
    ['{"msg":"password: token=\\"SUPER_SECRET\\""}', ['SUPER_SECRET'], '{"msg":"password: [hidden]"}'],
    ['err=\'password: token=\\"SUPER_SECRET\' api_key=\\"OTHER_SECRET\\"', ['SUPER_SECRET', 'OTHER_SECRET'], 'err=\'password: [hidden]\' api_key=\\"[hidden]\\"'],
    ['{"msg":"password: token=\'foo","raw":"api_key=\'SUPER_SECRET\'"}', ['foo', 'SUPER_SECRET'], '{"msg":"password: [hidden]","raw":"api_key=\'[hidden]\'"}'],
    ['{"msg":"outer \\"inner password: token=\'unclosed\\" tail","api_key":"SUPER_SECRET"}', ['unclosed', 'SUPER_SECRET'], '{"msg":"outer \\"inner password: [hidden]\\" tail","api_key":"[hidden]"}'],
    // Left-truncated closing-quote bridge with leading whitespace / `{`
    ['...password: token=" {"api_key": "SUPER_SECRET"}', ['SUPER_SECRET'], '...password: [hidden]" {"api_key": "[hidden]"}'],
    ['...password: token=" 502, "api_key": "SUPER_SECRET"}', ['SUPER_SECRET'], '...password: [hidden]" 502, "api_key": "[hidden]"}'],
    ['password: token=" SECRET"', ['SECRET'], 'password: [hidden]'],
    ['password: token="{"api_key":"SECRET"}"', ['SECRET'], 'password: [hidden]"{"api_key":"[hidden]"}"'],
    ['password: token=\'{"a":"SECRET"}\'', ['SECRET'], 'password: [hidden]'],
    ['password: token="{\\"a\\":\\"SECRET\\"}"', ['SECRET'], 'password: [hidden]'],
    // Stray unmatched quote earlier on line still redacts closed nested secret while protecting enclosing quotes
    ['SyntaxError: Unexpected token " in JSON; password: token="SUPER_SECRET"', ['SUPER_SECRET'], 'SyntaxError: Unexpected token " in JSON; password: [hidden]'],
    ['SyntaxError: Unexpected token \' in JSON; password: token=\'SUPER_SECRET\'', ['SUPER_SECRET'], 'SyntaxError: Unexpected token \' in JSON; password: [hidden]'],
    [`SyntaxError: Unexpected token " in JSON; password: token="${'Ym9iOnNlY3JldDE='}"`, ['Ym9iOnNlY3JldDE='], 'SyntaxError: Unexpected token " in JSON; password: [hidden]'],
    ['{"msg":"SyntaxError: Unexpected token \\" in JSON; password: token=\\"SUPER_SECRET\\""}', ['SUPER_SECRET'], '{"msg":"SyntaxError: Unexpected token \\" in JSON; password: [hidden]"}'],
    ['error="password: token=" secret="MY_RAW_SECRET"', ['MY_RAW_SECRET'], 'error="password: [hidden]" secret="[hidden]"'],
    ['error="password: token="secret="MY_RAW_SECRET"', ['MY_RAW_SECRET'], 'error="password: [hidden]"secret="[hidden]"'],
    // Stray quote before punctuation/space-prefixed quoted secrets & genuine enclosing-quote closures
    [`SyntaxError: Unexpected token " in JSON; ${'password'}="!${'MySecretPass123'}"`, ['MySecretPass123'], 'SyntaxError: Unexpected token " in JSON; password="[hidden]"'],
    [`SyntaxError: Unexpected token " in JSON; ${'password'}=".${'MySecretPass123'}"`, ['MySecretPass123'], 'SyntaxError: Unexpected token " in JSON; password="[hidden]"'],
    [`SyntaxError: Unexpected token " in JSON; ${'password'}=" ${'MySecretPass123'}"`, ['MySecretPass123'], 'SyntaxError: Unexpected token " in JSON; password="[hidden]"'],
    [`SyntaxError: Unexpected token " in JSON; ${'token'}="[${'MySecretToken'}]"`, ['MySecretToken'], 'SyntaxError: Unexpected token " in JSON; token="[hidden]"'],
    [`SyntaxError: Unexpected token " in JSON; ${'password'}=",${'MySecretPass123'}"`, ['MySecretPass123'], 'SyntaxError: Unexpected token " in JSON; password="[hidden]"'],
    [`SyntaxError: Unexpected token " in JSON; password: ${'token'}="!${'MySecretPass123'}"`, ['MySecretPass123'], 'SyntaxError: Unexpected token " in JSON; password: [hidden]'],
    [`SyntaxError: Unexpected token " in JSON; Authorization: Bearer "!${'MySecretToken'}"`, ['MySecretToken'], 'SyntaxError: Unexpected token " in JSON; Authorization: Bearer [hidden]'],
    [`SyntaxError: Unexpected token " in JSON; ${'password'}=" ${'MySecretPass123'}" status=500`, ['MySecretPass123'], 'SyntaxError: Unexpected token " in JSON; password="[hidden]" status=500'],
    ['Failed: "oops\npassword: token=" SECRET"', ['SECRET'], 'Failed: "oops\npassword: [hidden]'],
    ['Upstream returned "Basic Ym9iOnNlY3JldDE=". Details: {"api_key": "SUPER_SECRET"}', ['Ym9iOnNlY3JldDE=', 'SUPER_SECRET'], 'Upstream returned "Basic [hidden]". Details: {"api_key": "[hidden]"}'],
    ['{"msg": "password: ", "api_key": "SUPER_SECRET"}', ['SUPER_SECRET'], '{"msg": "password: ", "api_key": "[hidden]"}'],
    ['{"msg": "password: token="} "next"', [], '{"msg": "password: [hidden]"} "next"'],
    ['{"msg": "password: token="}', [], '{"msg": "password: [hidden]"}'],
    // Query `%2C`/`%3D`/`%22` auth-params + `Authorization=` / `?`/`&`/`#` boundaries
    ['https://relay.example.test/v1/link?authorization=Bearer%20id="1"%2Cmac="super_secret_123"&ok=1', ['super_secret_123'], 'https://relay.example.test/v1/link?authorization=[hidden]&ok=1'],
    ['https://relay.example.test/v1/link?authorization=Bearer%20id="1"%2Cmac%3D%22super_secret_123%22&ok=1', ['super_secret_123'], 'https://relay.example.test/v1/link?authorization=[hidden]&ok=1'],
    ['https://relay.example.test/v1/link?authorization=Bearer%20id="1"%2Cmac=super_secret_123&ok=1', ['super_secret_123'], 'https://relay.example.test/v1/link?authorization=[hidden]&ok=1'],
    ['https://relay.example.test/v1/link?x=Bearer%20id="1"%2C%09mac%3D%22super_secret_123%22&ok=1', ['super_secret_123'], 'https://relay.example.test/v1/link?x=Bearer%20[hidden]&ok=1'],
    ['https://relay.example.test/v1/link?x=Bearer%20id="k1"%2Cstatus%3D500&ok=1', ['k1'], 'https://relay.example.test/v1/link?x=Bearer%20[hidden]%2Cstatus%3D500&ok=1'],
    ['Authorization=Bearer id="1", code="abc", mac="super_secret_123"', ['abc', 'super_secret_123'], 'Authorization=Bearer [hidden]'],
    ['https://relay.example.test/v1/link?authorization=Bearer+id="1",code="abc",mac="super_secret_123"&ok=1', ['abc', 'super_secret_123'], 'https://relay.example.test/v1/link?authorization=[hidden]&ok=1'],
    ['{"msg":"?authorization=Bearer%20id=\\"1\\"%2Cbad=","api_key":"SUPER_SECRET"}', ['SUPER_SECRET'], '{"msg":"?authorization=[hidden]","api_key":"[hidden]"}'],
    ['{"msg":"?authorization=Bearer%20id=\\"1\\"%2Cbad%3D","api_key":"SUPER_SECRET"}', ['SUPER_SECRET'], '{"msg":"?authorization=[hidden]","api_key":"[hidden]"}'],
    ['{"msg":"?authorization=Bearer%20id=\\"1\\"%2Cbad%3D%22","raw":"a=%22b%22&api_key=SUPER_SECRET"}', ['SUPER_SECRET'], '{"msg":"?authorization=[hidden]","raw":"a=%22b%22&api_key=[hidden]"}'],
    // Unclosed quoted parameter before subsequent credential key
    ['err: Bearer realm="acme, token="SECRET_TOKEN"', ['acme', 'SECRET_TOKEN'], 'err: Bearer [hidden]'],
    ['err: Bearer realm="acme, api_key="SECRET_TOKEN"', ['acme', 'SECRET_TOKEN'], 'err: Bearer [hidden]'],
    ['{"msg":"Bearer realm=\\"acme, token=\\"SECRET_TOKEN\\""}', ['acme', 'SECRET_TOKEN'], '{"msg":"Bearer [hidden]"}'],
    ['err: Bearer realm="acme, "api_key": "SECRET_TOKEN"', ['acme', 'SECRET_TOKEN'], 'err: Bearer [hidden], "api_key": "[hidden]"'],
    ['password: a="unclosed --token="SUPER_SECRET"', ['unclosed', 'SUPER_SECRET'], 'password: [hidden] --token="[hidden]"'],
    ['err: Bearer realm="acme --api_key="SUPER_SECRET"', ['acme', 'SUPER_SECRET'], 'err: Bearer [hidden] --api_key="[hidden]"'],
    ['password: a="unclosed (token="SUPER_SECRET")', ['unclosed', 'SUPER_SECRET'], 'password: [hidden] (token="[hidden]")'],
    ['...password: token="secret="SUPER_SECRET"', ['SUPER_SECRET'], '...password: [hidden]"secret="[hidden]"'],
    ['err: Bearer realm="acme, token=" SUPER_SECRET"', ['acme', 'SUPER_SECRET'], 'err: Bearer [hidden]'],
    ['err: Bearer realm="acme, token="[SUPER_SECRET]"', ['acme', 'SUPER_SECRET'], 'err: Bearer [hidden]'],
    ['{"msg":"Bearer realm=\\"acme, \\\\\\"token\\\\\\": \\"SUPER_SECRET\\""}', ['acme', 'SUPER_SECRET'], '{"msg":"Bearer [hidden]"}'],
    ['{"msg":"Bearer realm=\\"acme, \\"token\\": \\"SUPER_SECRET\\""}', ['acme', 'SUPER_SECRET'], '{"msg":"Bearer [hidden], \\"token\\": \\"[hidden]\\""}'],
    // URL query boundary bounding (`&`/`#`/`%26`/`%23`) + `%3D` bridging guard
    ['https://example.com/v1?x=Bearer+id="unclosed&token="SUPER_SECRET"', ['unclosed', 'SUPER_SECRET'], 'https://example.com/v1?x=Bearer+[hidden]&token=[hidden]'],
    ['https://example.com/v1?x=Bearer%20id="unclosed&api_key="SUPER_SECRET"', ['unclosed', 'SUPER_SECRET'], 'https://example.com/v1?x=Bearer%20[hidden]&api_key=[hidden]'],
    ['https://example.com/v1?x=Bearer+id="unclosed#token="SUPER_SECRET"', ['unclosed', 'SUPER_SECRET'], 'https://example.com/v1?x=Bearer+[hidden]#token=[hidden]'],
    ['https://example.com/v1?x=Bearer%20id="1"%2Cmac%3D"unclosed, token="SUPER_SECRET"&ok=1', ['unclosed', 'SUPER_SECRET'], 'https://example.com/v1?x=Bearer%20[hidden]&ok=1'],
    ['https://example.com/v1?x=Bearer%20id="1"%2Cmac%3D"unclosed, status=500', ['unclosed'], 'https://example.com/v1?x=Bearer%20[hidden], status=500'],
    // Enclosing/closing quotes on `prefixHasTab`, `scanAuthPayloadEnd`, `bearer`, and `COLON_PREFIX_TOKEN_RE`
    ['{"msg": "password:\n", "api_key": "SUPER_SECRET"}', ['SUPER_SECRET'], '{"msg": "password:\n", "api_key": "[hidden]"}'],
    ['{"msg": "Authorization: Bearer ", "api_key": "SUPER_SECRET"}', ['SUPER_SECRET'], '{"msg": "Authorization: [hidden] ", "api_key": "[hidden]"}'],
    ['{"msg": "password: env: ", "api_key": "SUPER_SECRET"}', ['SUPER_SECRET'], '{"msg": "password: [hidden] ", "api_key": "[hidden]"}'],
    ['{"msg": "password: bearer ", "api_key": "SUPER_SECRET"}', ['SUPER_SECRET'], '{"msg": "password: [hidden] ", "api_key": "[hidden]"}'],
    // Truncated quoted Authorization / Proxy-Authorization headers & `[hidden]` / space-separated auth-param continuation
    ['{"Authorization": "Bearer id=\\"1\\", code=\\"CODE_SEC\\"', ['CODE_SEC'], '{"Authorization": "Bearer [hidden]'],
    ['{"Proxy-Authorization": "Bearer id=\\"1\\", code=\\"CODE_SEC\\"', ['CODE_SEC'], '{"Proxy-Authorization": "Bearer [hidden]'],
    ['Authorization: "Bearer id=\\"1\\", code=\\"CODE_SEC\\"', ['CODE_SEC'], 'Authorization: "Bearer [hidden]'],
    ['Authorization: \'Bearer id="1", code="CODE_SEC"', ['CODE_SEC'], 'Authorization: \'Bearer [hidden]'],
    ['{"Authorization": "Bearer id=\\"1\\", url=\\"https://internal.corp/secret\\"', ['internal.corp/secret'], '{"Authorization": "Bearer [hidden]'],
    ['Authorization: Bearer id=[hidden], mac="MAC_SEC"', ['MAC_SEC'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer realm=acme, sig="SIG_SEC"', ['acme', 'SIG_SEC'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer token="[hidden]" sig="SIG_SEC"', ['SIG_SEC'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer token="SECRET" code=4000', ['SECRET'], 'Authorization: Bearer [hidden] code=4000'],
    // Aligned ALREADY_REDACTED_NESTED_RE, `[hidden]` percent/glued suffixes, `%09` & 2-pass idempotency
    ['Bearer token=[hidden]', [], 'Bearer token=[hidden]'],
    ['Bearer token  = [hidden]', [], 'Bearer token  = [hidden]'],
    ['Bearer token="[hidden]"', [], 'Bearer token="[hidden]"'],
    ['Bearer token=[hidden]SECRET', ['SECRET'], 'Bearer [hidden]'],
    ['Bearer foo=[hidden]SECRET', ['SECRET'], 'Bearer [hidden]'],
    ['Bearer token="[hidden]SECRET"', ['SECRET'], 'Bearer [hidden]'],
    ['Bearer token="[hidden]", sig="SECRET"', ['SECRET'], 'Bearer [hidden]'],
    [`Bearer foo=${'ghp_'}${'1234567890abcdef123456'}%3DSUPER_SECRET`, ['1234567890', 'SUPER_SECRET'], 'Bearer [hidden]'],
    ['Bearer token="[hidden]"SECRET', ['SECRET'], 'Bearer [hidden]'],
    ['Basic user="[hidden]"MY_SEC', ['MY_SEC'], 'Basic [hidden]'],
    ['password: token="[hidden]"SIG_SEC', ['SIG_SEC'], 'password: [hidden]'],
    ['https://x/?x=Bearer%09id="SIG_SEC"&ok=1', ['SIG_SEC'], 'https://x/?x=Bearer%09[hidden]&ok=1'],
    ['Bearer a="foo Bearer b="SEC1 SEC2"', ['foo', 'SEC1', 'SEC2'], 'Bearer [hidden] Bearer [hidden]'],
    ['password: token="a"b"c"', ['b'], 'password: [hidden]"c"'],
    ['password:\n"secret": "SIG_SEC"', ['SIG_SEC'], 'password:\n"secret": "[hidden]"'],
    // Multiline/left-truncated trailing Bearer/scheme header must not swallow next JSON key
    ['{"msg": "line1\nAuthorization: Bearer ", "api_key": "SUPER_SECRET"}', ['SUPER_SECRET'], '{"msg": "line1\nAuthorization: [hidden] ", "api_key": "[hidden]"}'],
    ['...Authorization: Bearer ", "api_key": "SUPER_SECRET"}', ['SUPER_SECRET'], '...Authorization: [hidden] ", "api_key": "[hidden]"}'],
    ['...password: bearer ", "api_key": "SUPER_SECRET"}', ['SUPER_SECRET'], '...password: [hidden] ", "api_key": "[hidden]"}'],
    ['...password: env: ", "api_key": "SUPER_SECRET"}', ['SUPER_SECRET'], '...password: [hidden] ", "api_key": "[hidden]"}'],
    // Leading `[hidden]` glued suffixes (ghp/AKIA/JWT/sk/short suffix) & untouched `[hidden]`
    [`Bearer ${'ghp_'}${'1234567890abcdef123456'}%3DSUPER_SECRET`, ['1234567890', 'SUPER_SECRET'], 'Bearer [hidden]'],
    [`Bearer ${'ghp_'}${'1234567890abcdef123456'}.SUPER_SECRET`, ['1234567890', 'SUPER_SECRET'], 'Bearer [hidden]'],
    [`Bearer ${'AKIA'}${'IOSFODNN7EXAMPLE'}.SUPER_SECRET`, ['IOSFODNN7EXAMPLE', 'SUPER_SECRET'], 'Bearer [hidden]'],
    [`Bearer ${'eyJ'}${'hbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.sig1234'}%3DSUPER_SECRET`, ['sig1234', 'SUPER_SECRET'], 'Bearer [hidden]'],
    [`Bearer ${'sk-'}${'abcdef123456'}%3DSUPER_SECRET`, ['abcdef123456', 'SUPER_SECRET'], 'Bearer [hidden]'],
    ['Bearer [hidden]LEAK4', ['LEAK4'], 'Bearer [hidden]'],
    ['Bearer [hidden].x', ['.x'], 'Bearer [hidden]'],
    ['Bearer [hidden]', [], 'Bearer [hidden]'],
    ['Bearer [hidden], status=500', [], 'Bearer [hidden], status=500'],
    ['Bearer [hidden]%20ok', [], 'Bearer [hidden]%20ok'],
    // Double-backslash `bs === 2` quote frame safety
    ['Failed \\\\"password: token=\\\\" on \\\\"X-Api-Key: MY_SECRET_KEY\\\\"', ['MY_SECRET_KEY'], 'Failed \\\\"password: [hidden]" on \\\\"X-Api-Key: [hidden]"'],
    ['{"val": "foo\\\\"} password: token="SECRET"', ['SECRET'], '{"val": "foo\\\\"} password: [hidden]'],
    // `%20`-separated query auth params & `%3D`/`%22` first param after `Bearer%20`/`Bearer+`
    ['https://x/?authorization=Bearer%20id="1"%20mac="SECRET2"&ok=1', ['SECRET2'], 'https://x/?authorization=[hidden]&ok=1'],
    ['https://x/?authorization=Bearer%20id="1"%20token="SECRET2"&ok=1', ['SECRET2'], 'https://x/?authorization=[hidden]&ok=1'],
    ['https://x/?x=Bearer%20a%3D"LEAK21"&ok=1', ['LEAK21'], 'https://x/?x=Bearer%20[hidden]&ok=1'],
    ['https://x/?x=Bearer%20a%3D%22LEAK21%22&ok=1', ['LEAK21'], 'https://x/?x=Bearer%20[hidden]&ok=1'],
    ['https://x/?x=Bearer+a%3D"LEAK21"&ok=1', ['LEAK21'], 'https://x/?x=Bearer+[hidden]&ok=1'],
    // Already-redacted middle param in Bearer/Digest auth param lists + literal-space `%2C`
    ['Authorization: Bearer a="1" token="[hidden]" sig="LEAK42"', ['LEAK42'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer a=\\"1\\" token=\\"[hidden]\\" sig=\\"LEAK43\\"', ['LEAK43'], 'Authorization: Bearer [hidden]'],
    ['Bearer a="1" token="[hidden]" sig="LEAK41"', ['LEAK41'], 'Bearer [hidden]'],
    ['Authorization: Digest [hidden] api_key="[hidden]"', [], 'Authorization: Digest [hidden] api_key="[hidden]"'],
    ['Authorization: Digest a="1" token="[hidden]" sig="LEAK44"', ['LEAK44'], 'Authorization: Digest [hidden]'],
    ['Bearer a="1"%2Cb="LEAK29"', ['LEAK29'], 'Bearer [hidden]'],
    ['Bearer a="1"%2cb="LEAK30"', ['LEAK30'], 'Bearer [hidden]'],
    ['Bearer a="1"%2Cb%3D%22LEAK31%22', ['LEAK31'], 'Bearer [hidden]'],
    // Base64 / delimited quoted credentials ending in `=` must not be misclassified as bridging gaps
    [`Authorization: Bearer "user ${'Ym9iOnNlY3JldDE='}" failed`, ['Ym9iOnNlY3JldDE='], 'Authorization: Bearer [hidden] failed'],
    [`Authorization: Bearer token="alice ${'Ym9iOnNlY3JldDE='}" failed`, ['Ym9iOnNlY3JldDE='], 'Authorization: Bearer [hidden] failed'],
    [`Authorization: Digest response="k1,${'Ym9iOnNlY3JldDE='}".`, ['Ym9iOnNlY3JldDE='], 'Authorization: Digest [hidden].'],
    [`{"msg":"Authorization: Bearer creds=\\"id,${'Ym9iOnNlY3JldDE='}\\" failed"}`, ['Ym9iOnNlY3JldDE='], '{"msg":"Authorization: Bearer [hidden] failed"}'],
    ['SyntaxError: Unexpected " in response; Authorization: OAuth oauth_consumer_key="k1", oauth_signature="base64sig=" failed', ['k1', 'base64sig='], 'SyntaxError: Unexpected " in response; Authorization: OAuth [hidden] failed'],
    [`SyntaxError: Unexpected token " in JSON; password: token="${'Ym9iOnNlY3JldDE='}" failed`, ['Ym9iOnNlY3JldDE='], 'SyntaxError: Unexpected token " in JSON; password: [hidden] failed'],
    [`Authorization: Bearer token="alice ${'Ym9iOnNlY3JldDE='}" failed "not-a-secret"`, ['Ym9iOnNlY3JldDE='], 'Authorization: Bearer [hidden] failed "not-a-secret"'],
    [`Authorization: Bearer a="x,${'Ym9iOnNlY3JldDE='}", b="SUPER_SECRET"`, ['Ym9iOnNlY3JldDE=', 'SUPER_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer [hidden].', [], 'Authorization: Bearer [hidden].'],
    // Quoted OUTER_META_KEYS & `%20%3D` Bearer continuations + unquoted metadata preservation
    ['invalid header: Bearer id="1", code="OAUTH_CODE_SEC", mac="MAC_SUPER_SECRET"', ['OAUTH_CODE_SEC', 'MAC_SUPER_SECRET'], 'invalid header: Bearer [hidden]'],
    ['https://relay.example.test/v1/link?x=Bearer+id="1",code="OAUTH_CODE_SEC",mac="MAC_SUPER_SECRET"&ok=1', ['OAUTH_CODE_SEC', 'MAC_SUPER_SECRET'], 'https://relay.example.test/v1/link?x=Bearer+[hidden]&ok=1'],
    ['https://x/?x=Bearer%20id="1"%20mac%20%3D%22SUPER_SECRET%22&ok=1', ['SUPER_SECRET'], 'https://x/?x=Bearer%20[hidden]&ok=1'],
    ['Bearer token="SECRET", code=4000', ['SECRET'], 'Bearer [hidden], code=4000'],
    // Bridging-gap guard on scanKeyValueEnd + Cookie leading-space continuation + nested quoted key-value & Bearer edge cases
    ['error="password:"secret="MY_RAW_SECRET"', ['MY_RAW_SECRET'], 'error="password:"secret="[hidden]"'],
    ['...missing password:", "api_key": "SUPER_SECRET"}', ['SUPER_SECRET'], '...missing password:", "api_key": "[hidden]"}'],
    ['Cookie: a=" SECRET"; b=OTHER_SECRET', ['SECRET', 'OTHER_SECRET'], 'Cookie: [hidden]'],
    [`Bearer token=${'sk-'}${'abcdef123456'}`, ['abcdef123456'], 'Bearer token=[hidden]'],
    [`Bearer token=${'sk-'}[hidden]SECRET`, ['SECRET'], 'Bearer [hidden]'],
    ['Bearer id="1", sig:SUPER_SECRET_SIG', ['SUPER_SECRET_SIG'], 'Bearer [hidden]'],
    ['Bearer a=1, b="[hidden]", c="MY_SECRET"', ['MY_SECRET'], 'Bearer [hidden]'],
    ['Bearer status=500, detail=ok', [], 'Bearer [hidden], detail=ok'],
    ['Authorization: Bearer a="1" token="[hidden]" foo="MY_SECRET"', ['MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['password: token="[hidden]":MY_SECRET', ['MY_SECRET'], 'password: [hidden]'],
    ['Bearer token="[hidden]":MY_SECRET', ['MY_SECRET'], 'Bearer [hidden]'],
    ['password: token="SECRET":TAIL', ['SECRET', 'TAIL'], 'password: [hidden]'],
    ['password: "nested_key":"MY_SECRET"', ['MY_SECRET'], 'password: [hidden]'],
    ['password: "secret": "SIG_SEC"', ['SIG_SEC'], 'password: "secret": "[hidden]"'],
    ['Bearer X-Api-Key: SUPER_SECRET', ['SUPER_SECRET'], 'Bearer X-Api-Key: [hidden]'],
    ['Failed with Bearer abcdef123456: invalid', ['abcdef123456'], 'Failed with Bearer [hidden]: invalid'],
    // Right-truncated quoted credentials after stray quote / left-truncation + `. ` closing precision
    [`SyntaxError: Unexpected token " in JSON; ${'password'}="${'MY_SUPER_SECRET_TRUNCATED'}`, ['MY_SUPER_SECRET_TRUNCATED'], 'SyntaxError: Unexpected token " in JSON; password="[hidden]'],
    [`...failed", "api_key": "${'MY_SUPER_SECRET_TRUNCATED'}`, ['MY_SUPER_SECRET_TRUNCATED'], '...failed", "api_key": "[hidden]'],
    [`SyntaxError: Unexpected token " in JSON; ${'password'}=". ${'MY_SUPER_SECRET'}"`, ['MY_SUPER_SECRET'], 'SyntaxError: Unexpected token " in JSON; password="[hidden]"'],
    // Closed Base64 `=` / `:` secrets followed by `:` or unrelated later quoted field
    [`${'password'}="prod,${'Ym9iOnNlY3JldDE='}": failed for "alice"`, ['Ym9iOnNlY3JldDE='], 'password="[hidden]": failed for "alice"'],
    [`Authorization: Token "user ${'Ym9iOnNlY3JldDE='}": error "401"`, ['Ym9iOnNlY3JldDE='], 'Authorization: Token [hidden]: error "401"'],
    [`${'password'}="my secret:": error "401"`, ['my secret:'], 'password="[hidden]": error "401"'],
    [`Authorization="Token ${'Ym9iOnNlY3JldDE='}" msg=".err"`, ['Ym9iOnNlY3JldDE='], 'Authorization="Token [hidden]" msg=".err"'],
    [`SyntaxError: Unexpected token " in JSON; ${'password'}="${'Ym9iOnNlY3JldDE='}" msg="[401]"`, ['Ym9iOnNlY3JldDE='], 'SyntaxError: Unexpected token " in JSON; password="[hidden]" msg="[401]"'],
    // Stale QuoteTracker stack safety in redactBearerNestedAssignments
    ['{"outer":"{\\"msg\\":\\"Bearer%20a=1%2Cb=SECRET\\",\\"api_key\\":\\"SUPER_KEY\\"}"}', ['SECRET', 'SUPER_KEY'], '{"outer":"{\\"msg\\":\\"Bearer%20[hidden]\\",\\"api_key\\":\\"[hidden]\\"}"}'],
    ['"Bearer a=\\"1\\"" Bearer%20a=1%2Cb=SECRET', ['SECRET'], '"Bearer [hidden]" Bearer%20[hidden]'],
    // Dynamic `startsWithNextHeader` callback in Bearer/Basic redaction + `X-<sensitive>` headers
    ['Authorization: Bearer\nPassword: SUPER_SECRET', ['SUPER_SECRET'], 'Authorization: Bearer\nPassword: [hidden]'],
    ['Bearer\nToken: SUPER_SECRET', ['SUPER_SECRET'], 'Bearer\nToken: [hidden]'],
    ['Bearer\nAuth-Token: SUPER_SECRET', ['SUPER_SECRET'], 'Bearer\nAuth-Token: [hidden]'],
    ['Bearer\nAccess-Token: SUPER_SECRET', ['SUPER_SECRET'], 'Bearer\nAccess-Token: [hidden]'],
    ['Bearer\nSecret: SUPER_SECRET', ['SUPER_SECRET'], 'Bearer\nSecret: [hidden]'],
    ['Bearer\nApi-Token: SUPER_SECRET', ['SUPER_SECRET'], 'Bearer\nApi-Token: [hidden]'],
    ['Bearer\nX-Secret: SUPER_SECRET', ['SUPER_SECRET'], 'Bearer\nX-Secret: [hidden]'],
    ['Bearer Auth-Token: SUPER_SECRET', ['SUPER_SECRET'], 'Bearer Auth-Token: [hidden]'],
    // `%26<key>=` / `%23<key>=` boundary in scanQueryValueEnd
    ['https://x/?authorization=Bearer%20id="unclosed%26token="SECRET83"', ['unclosed', 'SECRET83'], 'https://x/?authorization=[hidden]%26token="[hidden]"'],
    ['https://x/?authorization=Bearer%20id="1"%26token="SECRET83"', ['SECRET83'], 'https://x/?authorization=[hidden]%26token="[hidden]"'],
    ['https://x/?authorization=Bearer%20id="1"%23token="SECRET83"', ['SECRET83'], 'https://x/?authorization=[hidden]%23token="[hidden]"'],
    ['https://x/?token=a%26b', ['a%26b'], 'https://x/?token=[hidden]'],
    // Spaced `:` / `=` unquoted RHS after quoted key + unclosed sensitive trailing assignment
    ['password: "foo": SECRET26', ['SECRET26'], 'password: [hidden]'],
    ['password: "foo" = SECRET27', ['SECRET27'], 'password: [hidden]'],
    ['password: "foo"=MY_SECRET', ['MY_SECRET'], 'password: [hidden]'],
    ['password: "foo": Custom SECRET30', ['SECRET30'], 'password: [hidden]'],
    ['password: "foo": SECRET26 status=500', ['SECRET26'], 'password: [hidden] status=500'],
    ['Authorization: "key": SUPER_SECRET', ['SUPER_SECRET'], 'Authorization: [hidden]'],
    ['Cookie: "sid"=SUPER_SECRET', ['SUPER_SECRET'], 'Cookie: [hidden]'],
    ['Bearer a="hello token=" SUPER_SECRET', ['hello', 'SUPER_SECRET'], 'Bearer [hidden] token=" [hidden]'],
    // `%20`/`%09` upgrade + glued `[hidden]token=` idempotency + quoted Bearer/Basic keys + double-escaped JSON queries
    ['Bearer token="a"%20sig="SECRET10"', ['SECRET10'], 'Bearer [hidden]'],
    ['Bearer id="1"%20mac="SECRET11"', ['SECRET11'], 'Bearer [hidden]'],
    ['password: a="x"token="SECRET116"', ['SECRET116'], 'password: [hidden]token="[hidden]"'],
    ['password: [hidden]token="SECRET"', ['SECRET'], 'password: [hidden]token="[hidden]"'],
    ['Bearer "foo": "SECRET88"', ['SECRET88'], 'Bearer [hidden]'],
    ['Basic "foo": "SECRET89"', ['SECRET89'], 'Basic [hidden]'],
    ['Authorization: Bearer "foo": SECRET90', ['SECRET90'], 'Authorization: Bearer [hidden]'],
    ['Bearer "foo": SECRET91', ['SECRET91'], 'Bearer [hidden]'],
    ['Bearer "foo"=SECRET92', ['SECRET92'], 'Bearer [hidden]'],
    ['{"msg":"Bearer \\"foo\\": SECRET93", "status": "ok"}', ['SECRET93'], '{"msg":"Bearer [hidden]", "status": "ok"}'],
    ['{"msg":"Bearer \\"foo\\": \\"SECRET88\\""}', ['SECRET88'], '{"msg":"Bearer [hidden]"}'],
    ['["Basic Ym9iOnNlY3JldDE=", "foo": "bar"]', ['Ym9iOnNlY3JldDE='], '["Basic [hidden]", "foo": "bar"]'],
    [
      JSON.stringify({ outer: JSON.stringify({ msg: '?authorization=Digest%20id="1"%2Cbad=', api_key: 'SUPER_SECRET' }) }),
      ['SUPER_SECRET'],
      JSON.stringify({ outer: JSON.stringify({ msg: '?authorization=[hidden]', api_key: '[hidden]' }) }),
    ],
    [
      JSON.stringify({ outer: JSON.stringify({ url: 'https://x/?token=', api_key: 'SUPER_SECRET' }) }),
      ['SUPER_SECRET'],
      JSON.stringify({ outer: JSON.stringify({ url: 'https://x/?token=', api_key: '[hidden]' }) }),
    ],
    // Base64 `=` secrets inside enclosing quotes must not be rejected by TRAILING_SINGLE_ASSIGNMENT_RE / TRAILING_ASSIGNMENT_TAIL_RE
    [`"Request failed: ${'token'}="${'YWJjZGVmMTIzNA='}" (status 401)"`, ['YWJjZGVmMTIzNA='], '"Request failed: token="[hidden]" (status 401)"'],
    [`"Authorization: Bearer ${'token'}="${'YWJjZGVmMTIzNA='}" ok"`, ['YWJjZGVmMTIzNA='], '"Authorization: Bearer [hidden] ok"'],
    [`"Authorization: Bearer ${'token'}="${'YWJjZGVmMTIzNA=='}" ok"`, ['YWJjZGVmMTIzNA=='], '"Authorization: Bearer [hidden] ok"'],
    [`"Request failed: ${'password'}="my secret=" (status 401)"`, ['my secret='], '"Request failed: password="[hidden]" (status 401)"'],
    [`"Request failed: ${'password'}="my secret=" ${'secret'}="${'REAL_SECRET'}"`, ['my secret=', 'REAL_SECRET'], '"Request failed: password="[hidden]" secret="[hidden]"'],
    // Unspaced `;` after pre-redacted `sk-[hidden]` / `[hidden]` in Bearer/Digest vs spaced `; status=500`
    [`Authorization: Bearer a="${'sk-'}${'1234567890123456789012345'}";b=REAL_SECRET_999`, ['1234567890', 'REAL_SECRET_999'], 'Authorization: Bearer [hidden]'],
    [`Authorization: Bearer a="${'ghp_'}${'1234567890abcdef123456'}";b=REAL_SECRET_999`, ['1234567890', 'REAL_SECRET_999'], 'Authorization: Bearer [hidden]'],
    [`Bearer a="${'sk-'}${'1234567890123456789012345'}";b=REAL_SECRET_999`, ['1234567890', 'REAL_SECRET_999'], 'Bearer [hidden]'],
    [`Bearer a=${'sk-'}${'1234567890123456789012345'};b=REAL_SECRET_999`, ['1234567890', 'REAL_SECRET_999'], 'Bearer [hidden]'],
    [`Authorization: Bearer a="${'sk-'}${'1234567890123456789012345'}";b="REAL_SECRET_999";c="MORE_SEC"`, ['1234567890', 'REAL_SECRET_999', 'MORE_SEC'], 'Authorization: Bearer [hidden]'],
    [`Authorization: Digest a="${'sk-'}${'1234567890123456789012345'}";b=REAL_SECRET_999`, ['1234567890', 'REAL_SECRET_999'], 'Authorization: Digest [hidden]'],
    ['password: token="[hidden]"; status=500', [], 'password: token="[hidden]"; status=500'],
    ['Bearer token="[hidden]"; status=500', [], 'Bearer token="[hidden]"; status=500'],
    ['{"msg": "Bearer a=\\"1\\";", "api_key": "SUPER_SECRET"}', ['SUPER_SECRET'], '{"msg": "Bearer [hidden];", "api_key": "[hidden]"}'],
    // Unquoted first auth param with space/`%20`-separated continuation + AUTH_CONTINUATION_KEYS in scanAuthParamListEnd
    [`Bearer ${'token'}=${'sk-'}${'abcdef123456'} sig="MY_SECRET"`, ['abcdef123456', 'MY_SECRET'], 'Bearer [hidden]'],
    [`Bearer foo=${'sk-'}${'abcdef123456'} mac="MY_SECRET"`, ['abcdef123456', 'MY_SECRET'], 'Bearer [hidden]'],
    [`https://x/?x=Bearer%20${'token'}=${'sk-'}${'abcdef123456'}%20mac=MY_SECRET&ok=1`, ['abcdef123456', 'MY_SECRET'], 'https://x/?x=Bearer%20[hidden]&ok=1'],
    ['Bearer token=[hidden] sig=MY_SECRET', ['MY_SECRET'], 'Bearer [hidden]'],
    ['Bearer token=[hidden] oauth_signature="MY_SECRET"', ['MY_SECRET'], 'Bearer [hidden]'],
    [`Bearer ${'token'}=${'sk-'}${'abcdef123456'} status=500`, ['abcdef123456'], 'Bearer token=[hidden] status=500'],
    ['Bearer token=[hidden] status=500', [], 'Bearer token=[hidden] status=500'],
    ['Bearer token=[hidden] sig=[hidden]', [], 'Bearer token=[hidden] sig=[hidden]'],
    [`Authorization: Bearer ${'token'}=${'sk-'}${'abcdef123456'} mac=MY_SECRET`, ['abcdef123456', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer token=[hidden] mac=MY_SECRET', ['MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Digest id=[hidden] response=MY_SECRET', ['MY_SECRET'], 'Authorization: Digest [hidden]'],
    ['Authorization: Digest id=[hidden] oauth_signature=MY_SECRET', ['MY_SECRET'], 'Authorization: Digest [hidden]'],
    // Enclosing closure precision on opaque symbol-prefixed secrets + Python string prefix apostrophe guard
    [`"failed ${'token'}="!${'MySecret123'}"x"`, ['MySecret123'], '"failed token="[hidden]"x"'],
    [`"failed ${'password'}=":${'MySecret123'}"x"`, ['MySecret123'], '"failed password="[hidden]"x"'],
    [`msg=f's foo ' ${'password'}='!${'MySecret123'}'x'`, ['MySecret123'], "msg=f's foo ' password='[hidden]'x'"],
    // Multi-param colon-quoted-key Authorization + already-redacted `[hidden]` prose preservation + next-header parity
    ['Authorization: "realm": "my_realm", "response": "REAL_SECRET_999"', ['my_realm', 'REAL_SECRET_999'], 'Authorization: [hidden]'],
    ['Authorization: "realm": "my_realm", X-Api-Key: SUPER_SECRET', ['my_realm', 'SUPER_SECRET'], 'Authorization: [hidden], X-Api-Key: [hidden]'],
    ['Failed to validate token: "[hidden]": expired signature', [], 'Failed to validate token: "[hidden]": expired signature'],
    ['Cookie: a=1; X-Api-Key: SUPER_SECRET', ['SUPER_SECRET'], 'Cookie: [hidden]; X-Api-Key: [hidden]'],
    ['Authorization: Digest realm="api", X-Api-Key: SUPER_SECRET', ['SUPER_SECRET'], 'Authorization: Digest [hidden], X-Api-Key: [hidden]'],
    // Unclosed leading-space quote actualValueStart slicing for schemes/colon-prefixes
    ['Authorization: " Token SUPER_SECRET_123', ['SUPER_SECRET_123'], 'Authorization: " Token [hidden]'],
    ['Authorization: " Digest realm=api, response=SUPER_SECRET_123', ['SUPER_SECRET_123'], 'Authorization: " Digest [hidden]'],
    ['Authorization: " CustomScheme SUPER_SECRET_123', ['SUPER_SECRET_123'], 'Authorization: " [hidden]'],
    ['password: " env: SUPER_SECRET_123', ['SUPER_SECRET_123'], 'password: " [hidden]'],
    // Quoted-key Cookie `;` continuation + sensitive quoted keys inside Authorization/Cookie headers
    ['Cookie: "sid"="SEC1"; b=SEC2', ['SEC1', 'SEC2'], 'Cookie: [hidden]'],
    ['Cookie: "sid": "SEC1"; b=SEC2', ['SEC1', 'SEC2'], 'Cookie: [hidden]'],
    ['Set-Cookie: "sid"="SEC1"; b=SEC2', ['SEC1', 'SEC2'], 'Set-Cookie: [hidden]'],
    ['Cookie: "sid"="SEC1"; "b"="SEC2"', ['SEC1', 'SEC2'], 'Cookie: [hidden]'],
    ['Cookie: "sid"="SEC1"; X-Api-Key: SUPER_SECRET', ['SEC1', 'SUPER_SECRET'], 'Cookie: [hidden]; X-Api-Key: [hidden]'],
    ['Authorization: "token": "k1", "response": "REAL_SECRET_999"', ['k1', 'REAL_SECRET_999'], 'Authorization: [hidden]'],
    ['Authorization: "api_key": "k1", "signature": "REAL_SIG_999"', ['k1', 'REAL_SIG_999'], 'Authorization: [hidden]'],
    ['Authorization: "token": "k1", "mac": "REAL_MAC_999"', ['k1', 'REAL_MAC_999'], 'Authorization: [hidden]'],
    ['Cookie: "token"="k1"; b="REAL_SEC_999"', ['k1', 'REAL_SEC_999'], 'Cookie: [hidden]'],
    // Enclosing quote closure with closing quote or opening grouping delimiter `(`, `{`, `<`
    [`"Request failed: ${'password'}=",${'MySecretPass'}""`, ['MySecretPass'], '"Request failed: password="[hidden]""'],
    [`SyntaxError: Unexpected token " in JSON; ${'password'}=",${'MySecretPass'}"(401)`, ['MySecretPass'], 'SyntaxError: Unexpected token " in JSON; password="[hidden]"(401)'],
    [`SyntaxError: Unexpected token " in JSON; ${'password'}=" ${'my secret pass'}"(401)`, ['my secret pass'], 'SyntaxError: Unexpected token " in JSON; password="[hidden]"(401)'],
    ['SyntaxError: Unexpected token " in JSON; Authorization: Bearer " my secret pass"(401)', ['my secret pass'], 'SyntaxError: Unexpected token " in JSON; Authorization: Bearer [hidden](401)'],
    // Glued or `;`-attached assignment keys after `Bearer [hidden]` / `token="[hidden]"` / `token=[hidden]`
    ['Authorization: Bearer [hidden]a="SUPER_SECRET_XYZ"', ['SUPER_SECRET_XYZ'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer token="[hidden]"a="SUPER_SECRET_XYZ"', ['SUPER_SECRET_XYZ'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer token=[hidden];a="SUPER_SECRET_XYZ"', ['SUPER_SECRET_XYZ'], 'Authorization: Bearer [hidden]'],
    [`Authorization: Bearer [hidden]${'secret'}="${'SUPER_SECRET_XYZ'}"`, ['SUPER_SECRET_XYZ'], 'Authorization: Bearer [hidden]'],
    [`Authorization: Bearer ${'token'}=${'sk-'}${'1234567890123456789012345'};a="SUPER_SECRET_XYZ"`, ['1234567890', 'SUPER_SECRET_XYZ'], 'Authorization: Bearer [hidden]'],
    ['Bearer [hidden]a="SUPER_SECRET_XYZ"', ['SUPER_SECRET_XYZ'], 'Bearer [hidden]'],
    // Folded Authorization headers (preserving `Bearer\n` + parity after whitespace collapse + `X-Api-Key:` boundary)
    ['Authorization: Bearer\nSUPER_SECRET_XYZ', ['SUPER_SECRET_XYZ'], 'Authorization: Bearer\n[hidden]'],
    ['Authorization: Bearer\r\n  SUPER_SECRET_XYZ', ['SUPER_SECRET_XYZ'], 'Authorization: Bearer\r\n  [hidden]'],
    [`Authorization: Basic\n${'Ym9iOnNlY3JldDE='}`, ['Ym9iOnNlY3JldDE='], 'Authorization: Basic\n[hidden]'],
    ['Proxy-Authorization: Bearer\nSUPER_SECRET_XYZ', ['SUPER_SECRET_XYZ'], 'Proxy-Authorization: Bearer\n[hidden]'],
    ['Authorization: Bearer\nX-Api-Key: SUPER_SECRET_XYZ', ['SUPER_SECRET_XYZ'], 'Authorization: Bearer\nX-Api-Key: [hidden]'],
    // Benign quoted metadata prose after standalone Basic/Bearer
    ['Basic error: "connection refused"', [], 'Basic error: "connection refused"'],
    ['Bearer header: "missing"', [], 'Bearer header: "missing"'],
    ['Authorization: Bearer error: "SECRET"', ['SECRET'], 'Authorization: Bearer [hidden]'],
    ['Bearer error: "1", sig="SECRET"', ['SECRET'], 'Bearer [hidden]'],
    // Triple-escaped JSON (7 backslashes) + 4-backslash quotes + `bs=2` 2-pass idempotency
    [
      JSON.stringify({ a: JSON.stringify({ b: JSON.stringify({ msg: `password: ${'token'}="${'SUPER_SECRET_XYZ'}"` }) }) }),
      ['SUPER_SECRET_XYZ'],
      JSON.stringify({ a: JSON.stringify({ b: JSON.stringify({ msg: 'password: [hidden]' }) }) }),
    ],
    [
      JSON.stringify({ a: JSON.stringify({ b: JSON.stringify({ msg: `Authorization: Bearer ${'token'}="${'SUPER_SECRET_XYZ'}"` }) }) }),
      ['SUPER_SECRET_XYZ'],
      JSON.stringify({ a: JSON.stringify({ b: JSON.stringify({ msg: 'Authorization: Bearer [hidden]' }) }) }),
    ],
    [
      JSON.stringify({ a: JSON.stringify({ b: JSON.stringify({ ['token']: `${'SUPER_SECRET'}_XYZ` }) }) }),
      ['SUPER_SECRET_XYZ'],
      JSON.stringify({ a: JSON.stringify({ b: JSON.stringify({ token: '[hidden]' }) }) }),
    ],
    [`password: ${'token'}=\\\\\\\\"${'SUPER_SECRET_XYZ'}\\\\\\\\"`, ['SUPER_SECRET_XYZ'], 'password: [hidden]'],
    [`Failed \\\\"password: ${'token'}=\\\\"${'SUPER_SECRET_XYZ'}\\\\"\\\\" ok`, ['SUPER_SECRET_XYZ'], 'Failed \\\\"password: [hidden]\\\\" ok'],
    // `sk-[hidden]` comma continuation idempotency + `Bearer%0a` + Python string literals
    ['Authorization: Bearer sk-[hidden], secret="realpass999"', ['realpass999'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer [hidden], secret="[hidden]"', [], 'Authorization: Bearer [hidden], secret="[hidden]"'],
    ['Bearer%0aSUPER_SECRET_XYZ', ['SUPER_SECRET_XYZ'], 'Bearer%0a[hidden]'],
    [`password: ${'token'}=r'${'SUPER_SECRET_XYZ'}'`, ['SUPER_SECRET_XYZ'], 'password: [hidden]'],
    [`Bearer ${'token'}=r'${'SUPER_SECRET_XYZ'}'`, ['SUPER_SECRET_XYZ'], 'Bearer [hidden]'],
    [`password: ${'token'}=b"${'SUPER_SECRET_XYZ'}"`, ['SUPER_SECRET_XYZ'], 'password: [hidden]'],
    [`password: ${'token'}=f"${'SUPER_SECRET_XYZ'}"`, ['SUPER_SECRET_XYZ'], 'password: [hidden]'],
    [`${'token'}=r'${'MY SECRET PASS'}'`, ['MY SECRET PASS'], 'token=[hidden]'],
    // Compound Bearer/Basic tokens after pre-redacted `sk-`/`eyJ` + enclosing vs non-enclosing quotes
    [`{"error": "upstream rejected Bearer ${'sk-'}${'12345678901234567890'}+SECRET_TAIL="}`, ['1234567890', 'SECRET_TAIL'], '{"error": "upstream rejected Bearer [hidden]"}'],
    [`{"error": "Bearer ${'eyJ'}${'hbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.abcdefghij'}/SECRET_TAIL="}`, ['abcdefghij', 'SECRET_TAIL'], '{"error": "Bearer [hidden]"}'],
    [`{"error": "Basic ${'sk-'}${'12345678901234567890'}/EXTRA_SECRET="}`, ['1234567890', 'EXTRA_SECRET'], '{"error": "Basic [hidden]"}'],
    [`Bearer ${'sk-'}${'1234567890'}/foo="REAL_SECRET_VAL"`, ['1234567890', 'REAL_SECRET_VAL'], 'Bearer [hidden]'],
    [`Bearer ${'sk-'}${'1234567890'}="REAL_SECRET_VAL"`, ['1234567890', 'REAL_SECRET_VAL'], 'Bearer [hidden]'],
    [`{"error": "Bearer ${'sk-'}${'1234567890'}/foo=\\"REAL_SECRET_VAL\\""}`, ['1234567890', 'REAL_SECRET_VAL'], '{"error": "Bearer [hidden]"}'],
    [`...Bearer ${'sk-'}${'1234567890'}+SECRET_TAIL="}`, ['1234567890', 'SECRET_TAIL'], '...Bearer [hidden]"}'],
    [`...Bearer ${'sk-'}${'1234567890'}+SECRET_TAIL=", "api_key": "SUPER_SECRET"}`, ['1234567890', 'SECRET_TAIL', 'SUPER_SECRET'], '...Bearer [hidden]", "api_key": "[hidden]"}'],
    [`Bearer [hidden]${'secret'}="${'SUPER_SECRET_XYZ'}"`, ['SUPER_SECRET_XYZ'], 'Bearer [hidden]'],
    // Backtracking-safe `committedEnd === -1` rewind for nested Bearer/Basic inside benign quoted metadata
    [`Basic error: "Authorization: Bearer ${'token'}='${'SUPER_SECRET'}'"`, ['SUPER_SECRET'], 'Basic error: "Authorization: Bearer [hidden]"'],
    [`Bearer header: "invalid Bearer ${'key'}='${'SUPER_SECRET'}'"`, ['SUPER_SECRET'], 'Bearer header: "invalid Bearer [hidden]"'],
    ['Authorization: Digest [hidden] token="sk-[hidden]" foo="unclosed', ['unclosed'], 'Authorization: Digest [hidden]'],
    ['Authorization: Digest [hidden] token="[hidden]" "safe"', [], 'Authorization: Digest [hidden] token="[hidden]" "safe"'],
    // Unified `isBenignBearerMetaProse` predicate (`=` vs `: ` vs unspaced `:`) + sensitive/auth colon payloads
    ['Bearer status="my_secret_token"', ['my_secret_token'], 'Bearer [hidden]'],
    ['Bearer url="https://internal.corp/secret"', ['internal.corp/secret'], 'Bearer [hidden]'],
    ['Bearer header="S1"', ['S1'], 'Bearer [hidden]'],
    ['Bearer status="S1"', ['S1'], 'Bearer [hidden]'],
    ['Bearer code="S1"', ['S1'], 'Bearer [hidden]'],
    ['Bearer code: S1', [], 'Bearer code: S1'],
    ['Bearer code: 401', [], 'Bearer code: 401'],
    ['Bearer status: 401', [], 'Bearer status: 401'],
    ['Bearer error:SECRET', ['SECRET'], 'Bearer [hidden]'],
    ['Bearer code:S1', ['S1'], 'Bearer [hidden]'],
    ['Basic alice:SUPER_PASS', ['alice', 'SUPER_PASS'], 'Basic [hidden]'],
    ['Bearer token: SUPER_SECRET', ['SUPER_SECRET'], 'Bearer token: [hidden]'],
    ['Bearer secret: SUPER_SECRET', ['SUPER_SECRET'], 'Bearer secret: [hidden]'],
    ['Bearer token : SUPER_SECRET', ['SUPER_SECRET'], 'Bearer [hidden]'],
    ['Authorization: Bearer status: SUPER_SECRET', ['SUPER_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer\n  status: 401', [], 'Authorization: [hidden]\n  status: 401'],
    ['Authorization: Bearer\n  code: 401', [], 'Authorization: [hidden]\n  code: 401'],
    // Tightened `%26`/`%23` query boundary (only breaks on `keyValue`-sensitive keys or HTTP headers)
    ['https://x.test?token=abc%23auth=PW999', ['abc', 'PW999'], 'https://x.test?token=[hidden]'],
    ['{"error": "https://x.test?token=a%26x=SUPERSECRET"}', ['SUPERSECRET'], '{"error": "https://x.test?token=[hidden]"}'],
  ]

  for (const [input, forbidden, expected] of cases) {
    const out = cleanText(input, { home: '' })
    const linkOut = sanitizeSocketDiagnosticText(input, 4096)
    for (const secret of forbidden) {
      assert.equal(out.includes(secret), false, `cleanText nested case leaked ${secret}: ${out}`)
      assert.equal(linkOut.includes(secret), false, `sanitizeSocketDiagnosticText nested case leaked ${secret}: ${linkOut}`)
    }
    assert.equal(out, expected)
    assert.equal(cleanText(out, { home: '' }), expected)
    const expectedLink = expected.replace(/\s+/g, ' ').trim()
    assert.equal(linkOut, expectedLink, `ds-bot vs link parity mismatch for ${input}`)
    assert.equal(sanitizeSocketDiagnosticText(linkOut, 4096), expectedLink, `link not 2-pass idempotent for ${input}`)
  }

  // `ds-bot`-only sk-[hidden] preservation on non-sensitive nested key (link uses plain `[hidden]`)
  const skNestedOut = cleanText(`Bearer foo=${'sk-'}${'abcdef123456'}`, { home: '' })
  assert.equal(skNestedOut, 'Bearer foo=sk-[hidden]')
  assert.equal(cleanText(skNestedOut, { home: '' }), skNestedOut)

  // Multiline cases where ds-bot preserves line breaks while link flattens newlines via stripControlChars (both 0 leaks + 100% 2-pass idempotent)
  for (const [input, forbidden, expectedDsb, expectedLink] of [
    ['Bearer id="k1",\nfoo="bar"', ['k1'], 'Bearer [hidden],\nfoo="bar"', 'Bearer [hidden]'],
    ['password:\ntoken="SUPER_SECRET"', ['SUPER_SECRET'], 'password:\ntoken="[hidden]"', 'password: [hidden]'],
    ['Authorization:\napi_key="SUPER_SECRET"', ['SUPER_SECRET'], 'Authorization:\napi_key="[hidden]"', 'Authorization: [hidden]'],
    ['Expected Bearer\ntoken="SUPER_SECRET"', ['SUPER_SECRET'], 'Expected Bearer\ntoken="[hidden]"', 'Expected Bearer [hidden]'],
    ['Authorization: Bearer\napi_key="SUPER_SECRET"', ['SUPER_SECRET'], 'Authorization: [hidden]\napi_key="[hidden]"', 'Authorization: Bearer [hidden]'],
    ['password: env:\ntoken="SUPER_SECRET"', ['SUPER_SECRET'], 'password: [hidden]\ntoken="[hidden]"', 'password: [hidden]'],
    ['Authorization: Token\napi_key:"SUPER_SECRET"', ['SUPER_SECRET'], 'Authorization: [hidden]\napi_key:"[hidden]"', 'Authorization: Token [hidden]'],
    ['Authorization: CustomScheme\ntoken="SUPER_SECRET"', ['SUPER_SECRET'], 'Authorization: [hidden]\ntoken="[hidden]"', 'Authorization: [hidden]'],
    ['Cookie: sid="unclosed\napi_key="SECRET"', ['unclosed', 'SECRET'], 'Cookie: [hidden]\napi_key="[hidden]"', 'Cookie: [hidden]"'],
    ['Authorization: Digest realm="unclosed\napi_key="SECRET"', ['unclosed', 'SECRET'], 'Authorization: Digest [hidden]\napi_key="[hidden]"', 'Authorization: Digest [hidden]'],
    ['password: Bearer "unclosed\napi_key="SECRET"', ['unclosed', 'SECRET'], 'password: Bearer [hidden]\napi_key="[hidden]"', 'password: Bearer [hidden] api_key="[hidden]"'],
    ['password: "unclosed\napi_key="SECRET"', ['unclosed', 'SECRET'], 'password: "[hidden]\napi_key="[hidden]"', 'password: "[hidden] api_key="[hidden]"'],
    ['"Bearer\nfoo=" and "api_key": "SUPER_SECRET"', ['SUPER_SECRET'], '"Bearer\nfoo=" and "api_key": "[hidden]"', '"Bearer [hidden]" and "api_key": "[hidden]"'],
    ['Bearer\nX-Api-Key: SUPER_SECRET', ['SUPER_SECRET'], 'Bearer\nX-Api-Key: [hidden]', 'Bearer X-Api-Key: [hidden]'],
    ['Error: expired token:\nstatus=401', [], 'Error: expired token:\nstatus=401', 'Error: expired token: [hidden]'],
    ['token:\n"detail": "ok"', [], 'token:\n"detail": "ok"', 'token: [hidden]'],
    ['password:\n"a": "ok"', [], 'password:\n"a": "ok"', 'password: [hidden]'],
    ['password:\n"a": "ok", "api_key": "SUPER_SECRET"', ['SUPER_SECRET'], 'password:\n"a": "ok", "api_key": "[hidden]"', 'password: [hidden], "api_key": "[hidden]"'],
    ['password:\n"a.b": "ok", "api_key": "SUPER_SECRET"', ['SUPER_SECRET'], 'password:\n"a.b": "ok", "api_key": "[hidden]"', 'password: [hidden], "api_key": "[hidden]"'],
  ]) {
    const out = cleanText(input, { home: '' })
    const linkOut = sanitizeSocketDiagnosticText(input, 4096)
    for (const secret of forbidden) {
      assert.equal(out.includes(secret), false, `cleanText multiline case leaked ${secret}: ${out}`)
      assert.equal(linkOut.includes(secret), false, `link multiline case leaked ${secret}: ${linkOut}`)
    }
    assert.equal(out, expectedDsb)
    assert.equal(cleanText(out, { home: '' }), expectedDsb)
    assert.equal(linkOut, expectedLink)
    assert.equal(sanitizeSocketDiagnosticText(linkOut, 4096), expectedLink)
  }

  // ReDoS & O(N) linear scaling checks (n = 500, 2000, 8000)
  const started = performance.now()
  const generators = [
    n => 'password: a="'.repeat(n),
    n => `Authorization: key="${'x\\" '.repeat(n)}`,
    n => 'Bearer id="k1", '.repeat(n),
    n => 'Bearer a=\\"x Bearer b=\\\\\\"y '.repeat(n),
    n => `{"msg":"${"password: a='".repeat(n)}","api_key":"SECRET"}`,
    n => `SyntaxError: " ${'password: a="'.repeat(n)}`,
    n => `https://x/?authorization=Bearer%20${'id="1"%2C'.repeat(n)}mac="SECRET"&ok=1`,
    n => `err: Bearer ${'realm="a, '.repeat(n)}token="SECRET"`,
    n => `"${'Bearer a=\\"x '.repeat(n)}`,
    n => `{"msg":"Bearer a='1' ${"password: b='x ".repeat(n)}`,
    n => `Bearer ${'[hidden]'.repeat(n)}x`,
    n => `a=1 ${'Bearer a=\\"x " '.repeat(n)}`,
    n => `${'[hidden] '.repeat(n)}${'token=1 '.repeat(n)}`,
    n => `Authorization: Bearer ${'a="1";'.repeat(n)}b="SECRET"`,
    n => `${'\\\\'.repeat(n)}x`,
    n => `password=" ${'token=\\" '.repeat(n)}`,
    n => 'Basic error: "x" '.repeat(n),
    n => `Basic error: "${'Basic error: \\"x\\" '.repeat(n)}"`,
    n => `Basic error: "${'Basic error: \\"'.repeat(n)}`,
    n => 'Authorization: Digest [hidden] password="[hidden]" x="'.repeat(n),
  ]
  for (const gen of generators) {
    const t500Start = performance.now()
    cleanText(gen(500), { home: '' })
    const t500 = performance.now() - t500Start
    cleanText(gen(2_000), { home: '' })
    const t8000Start = performance.now()
    cleanText(gen(8_000), { home: '' })
    const t8000 = performance.now() - t8000Start
    assert.ok(t8000 < Math.max(150, t500 * 35), `O(N) scaling regression (n=500: ${t500.toFixed(1)}ms, n=8000: ${t8000.toFixed(1)}ms)`)
  }
  const elapsed = performance.now() - started
  assert.ok(elapsed < 1500, `nested quoted assignment cleanText must run in linear time (<1500ms), took ${elapsed.toFixed(1)}ms`)
})
