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

test('cleanText redacts nested quoted credential assignments without corrupting padded Base64 or outer quotes', () => {
  const cases = [
    // Nested quoted assignments across raw, single-quoted, escaped JSON, and double-escaped JSON.
    ['password: token="my secret" status=500', ['my secret'], 'password: [hidden] status=500'],
    ["password: token='my secret' status=500", ['my secret'], 'password: [hidden] status=500'],
    ['{"msg": "password: token=\\"my secret\\" status=500"}', ['my secret'], '{"msg": "password: [hidden] status=500"}'],
    ['{"msg": "{\\"inner\\": \\"password: token=\\\\\\"my secret\\\\\\"\\"}"}', ['my secret'], '{"msg": "{\\"inner\\": \\"password: [hidden]\\"}"}'],
    ['password: token=" SECRET"', ['SECRET'], 'password: [hidden]'],
    ['{"msg": "password: token=\\" SECRET\\""}', ['SECRET'], '{"msg": "password: [hidden]"}'],
    ['password: env: token="my secret" status=500', ['my secret'], 'password: [hidden] status=500'],
    ['password: token="" api_key="API_SECRET"', ['API_SECRET'], 'password: [hidden] api_key="[hidden]"'],
    ['password: token=" MY_UNCLOSED_SEC', ['MY_UNCLOSED_SEC'], 'password: [hidden]'],
    ['{"msg": "password: token=\\" MY_UNCLOSED_SEC"}', ['MY_UNCLOSED_SEC'], '{"msg": "password: [hidden]"}'],
    ['password: token=" 987654 "x', ['987654'], 'password: [hidden]'],
    ['password: token="password=" status=500', ['password='], 'password: [hidden] status=500'],
    ['password: token=" SECRET_VALUE, msg="foo"', ['SECRET_VALUE'], 'password: [hidden], msg="foo"'],
    ['password: token=" SECRET_VALUE, api_key="API_SECRET"', ['SECRET_VALUE', 'API_SECRET'], 'password: [hidden], api_key="[hidden]"'],
    // Bearer/Basic nested quoted assignments, multi-param lists, metadata preservation, and encoded forms.
    ['Authorization: Bearer token:"SECRET"', ['SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: CustomScheme key:"SECRET"', ['SECRET'], 'Authorization: [hidden]'],
    ['Authorization: Digest token:"SECRET"', ['SECRET'], 'Authorization: Digest [hidden]'],
    ['Bearer foo="bar"', ['bar'], 'Bearer [hidden]'],
    ['Bearer+token="SECRET"', ['SECRET'], 'Bearer+[hidden]'],
    ['Authorization: Bearer id="k1", sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer id="", sig="SIG_SECRET"', ['SIG_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Proxy-Authorization: Basic u="alice", response="deadbeef"', ['alice', 'deadbeef'], 'Proxy-Authorization: Basic [hidden]'],
    ['https://example.com/ws?authorization=Bearer+id="k1",+sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'https://example.com/ws?authorization=[hidden]'],
    ['https://example.test/?Authorization=Bearer%20id="123",key="secret_key"', ['123', 'secret_key'], 'https://example.test/?Authorization=[hidden]'],
    ['detail="Bearer id=\\"k1\\", sig=MY_SECRET"', ['k1', 'MY_SECRET'], 'detail="Bearer [hidden]"'],
    ['https://example.com/?x=Bearer+id="k1",+sig=MY_SECRET&ok=1', ['k1', 'MY_SECRET'], 'https://example.com/?x=Bearer+[hidden]&ok=1'],
    ['Bearer id="k1", code=401, sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Bearer [hidden]'],
    ['Bearer id="k1", error=invalid, sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Bearer [hidden]'],
    ['detail="Bearer id=\\"k1\\", code=401, sig=\\"MY_SECRET\\""', ['k1', 'MY_SECRET'], 'detail="Bearer [hidden]"'],
    ['https://example.com/?x=Bearer+id="k1",+code=401,+sig="MY_SECRET"&ok=1', ['k1', 'MY_SECRET'], 'https://example.com/?x=Bearer+[hidden]&ok=1'],
    ['Bearer id="k1", code=401, code=401, code=401, code=401, code=401, sig="SECRET"', ['k1', 'SECRET'], 'Bearer [hidden]'],
    ['Bearer a="1", detail="Bad Gateway"', ['"1"'], 'Bearer [hidden], detail="Bad Gateway"'],
    ['Bearer a="1", detail="Bearer token=\\"SECRET\\""', ['"1"', 'SECRET'], 'Bearer [hidden], detail="Bearer [hidden]"'],
    ['Authorization: Bearer id="k1", code=401, status=500', ['k1'], 'Authorization: Bearer [hidden], code=401, status=500'],
    ['next=https%3A%2F%2Fx%2F%3Ftoken%3DBearer%20id%3D%22k1%22%2C%20sig%3D%22MY_SECRET%22', ['k1', 'MY_SECRET'], 'next=https%3A%2F%2Fx%2F%3Ftoken%3D[hidden]'],
    ['detail="Bearer%20id=%22k1%22%2C%20sig=%22MY_SECRET%22"', ['k1', 'MY_SECRET'], 'detail="Bearer%20[hidden]"'],
    // Cookie leading-space quoted pairs continue scanning semicolon-separated lists idempotently.
    ['Cookie: a=" SECRET"; b=OTHER_SECRET', ['SECRET', 'OTHER_SECRET'], 'Cookie: [hidden]'],
    ['Cookie: a=" SECRET" ; b=OTHER_SECRET', ['SECRET', 'OTHER_SECRET'], 'Cookie: [hidden]'],
    ['Cookie: a=" SECRET"; b=" OTHER_SECRET"; c=THIRD_SECRET', ['SECRET', 'OTHER_SECRET', 'THIRD_SECRET'], 'Cookie: [hidden]'],
    ['Cookie: a=1; b=" SECRET"; c=OTHER_SECRET', ['SECRET', 'OTHER_SECRET'], 'Cookie: [hidden]'],
    ['Cookie: a=" SECRET"; not a cookie', ['SECRET'], 'Cookie: [hidden]; not a cookie'],
    ['Set-Cookie: session=" SECRET"; HttpOnly; Path=/', ['SECRET'], 'Set-Cookie: [hidden]; HttpOnly; Path=/'],
    ['{"msg": "Cookie: a=\\" SECRET\\"; b=OTHER_SECRET"}', ['SECRET', 'OTHER_SECRET'], '{"msg": "Cookie: [hidden]"}'],
    ['{"msg": "Cookie: a="}, {"api_key": "SUPER_SECRET"}', ['SUPER_SECRET'], '{"msg": "Cookie: [hidden]"}, {"api_key": "[hidden]"}'],
    // Padded Base64 Basic/Bearer credentials and closing outer quotes must never be corrupted.
    ['["Basic Ym9iOnNlY3JldDE=", 502, "Bad Gateway"]', ['Ym9iOnNlY3JldDE='], '["Basic [hidden]", 502, "Bad Gateway"]'],
    ['["Basic Ym9iOnNlY3JldDE=",502,"Bad Gateway"]', ['Ym9iOnNlY3JldDE='], '["Basic [hidden]",502,"Bad Gateway"]'],
    ['["Basic Ym9iOnNlY3JldDE==","Bad Gateway"]', ['Ym9iOnNlY3JldDE=='], '["Basic [hidden]","Bad Gateway"]'],
    ['{"msg": "[\\"Basic Ym9iOnNlY3JldDE=\\", 502, \\"Bad Gateway\\"]"}', ['Ym9iOnNlY3JldDE='], '{"msg": "[\\"Basic [hidden]\\", 502, \\"Bad Gateway\\"]"}'],
    ["[rb'Basic Ym9iOnNlY3JldDE=', 502, rb'Bad Gateway']", ['Ym9iOnNlY3JldDE='], "[rb'Basic [hidden]', 502, rb'Bad Gateway']"],
    ["[fr'Basic Ym9iOnNlY3JldDE=', 502, fr'Bad Gateway']", ['Ym9iOnNlY3JldDE='], "[fr'Basic [hidden]', 502, fr'Bad Gateway']"],
    ['Upstream returned "Basic Ym9iOnNlY3JldDE=". Details: {"api_key": "SUPER_SECRET"}', ['Ym9iOnNlY3JldDE=', 'SUPER_SECRET'], 'Upstream returned "Basic [hidden]". Details: {"api_key": "[hidden]"}'],
    ['Failed on "password: token=". Payload: {"api_key": "SUPER_SECRET"}', ['SUPER_SECRET'], 'Failed on "password: [hidden]". Payload: {"api_key": "[hidden]"}'],
    ['{"msg": "Failed on \\"password: token=\\". Payload: {\\"api_key\\": \\"SUPER_SECRET\\"}"}', ['SUPER_SECRET'], '{"msg": "Failed on \\"password: [hidden]\\". Payload: {\\"api_key\\": \\"[hidden]\\"}"}'],
    ['{"msg": "line1\nBasic Ym9iOnNlY3JldDE="} failed {"api_key": "SUPER_SECRET"}', ['Ym9iOnNlY3JldDE=', 'SUPER_SECRET'], '{"msg": "line1\nBasic [hidden]"} failed {"api_key": "[hidden]"}'],
    ['{"msg": "line1\nBasic Ym9iOnNlY3JldDE="} failed with "Bad Gateway"', ['Ym9iOnNlY3JldDE='], '{"msg": "line1\nBasic [hidden]"} failed with "Bad Gateway"'],
    ['error="line1\npassword: token=" failed with {"api_key": "SUPER_SECRET"}', ['SUPER_SECRET'], 'error="line1\npassword: [hidden]" failed with {"api_key": "[hidden]"}'],
    ['...Basic Ym9iOnNlY3JldDE=" failed with {"api_key": "SUPER_SECRET"}', ['Ym9iOnNlY3JldDE=', 'SUPER_SECRET'], '...Basic [hidden]" failed with {"api_key": "[hidden]"}'],
    ['...Basic Ym9iOnNlY3JldDE=". Details: "Bad Gateway"', ['Ym9iOnNlY3JldDE='], '...Basic [hidden]". Details: "Bad Gateway"'],
    ['"Basic Ym9iOnNlY3JldDE=" "Bad Gateway"', ['Ym9iOnNlY3JldDE='], '"Basic [hidden]" "Bad Gateway"'],
    ['Authorization: Basic ZGVtbzpwd2Q= rejected by proxy', ['ZGVtbzpwd2Q='], 'Authorization: Basic [hidden] rejected by proxy'],
    ['Authorization: Basic Ym9iOnNlY3JldDE= api_key="SUPER_SECRET"', ['Ym9iOnNlY3JldDE=', 'SUPER_SECRET'], 'Authorization: Basic [hidden] api_key="[hidden]"'],
    ['Authorization: Basic Ym9iOnNlY3JldDE= X-Api-Key: MY_API_KEY_999', ['Ym9iOnNlY3JldDE=', 'MY_API_KEY_999'], 'Authorization: Basic [hidden] X-Api-Key: [hidden]'],
    ['Authorization: Basic Ym9iOnNlY3JldDE= Cookie: session="MY_COOKIE"', ['Ym9iOnNlY3JldDE=', 'MY_COOKIE'], 'Authorization: Basic [hidden] Cookie: [hidden]'],
    ['Basic Ym9iOnNlY3JldDE= "password": "SUPER_SECRET"', ['Ym9iOnNlY3JldDE=', 'SUPER_SECRET'], 'Basic [hidden] "password": "[hidden]"'],
    ['Bearer+%20MY_SUPER_SECRET', ['MY_SUPER_SECRET'], 'Bearer+%20[hidden]'],
    ['{"detail":"Basic+YWJj+ZGVm+MTIz","ok":1}', ['YWJj', 'ZGVm', 'MTIz'], '{"detail":"Basic+[hidden]","ok":1}'],
    ['{"detail":"Bearer+abc+SUPER_SECRET_12"}', ['SUPER_SECRET_12'], '{"detail":"Bearer+[hidden]"}'],
    // Apostrophes, contractions, and stray unmatched quotes must not poison redaction.
    ["can't use b's key: password: token=' SECRET'", ['SECRET'], "can't use b's key: password: [hidden]"],
    ["u're error: password: token=' SECRET'", ['SECRET'], "u're error: password: [hidden]"],
    ["O'Brien's password: token=' SECRET'", ['SECRET'], "O'Brien's password: [hidden]"],
    ['Unexpected " in input\npassword: token=" SECRET" status=500', ['SECRET'], 'Unexpected " in input\npassword: [hidden] status=500'],
    ['Unexpected " in input\nAuthorization: Bearer id="k1", sig=" SECRET"', ['k1', 'SECRET'], 'Unexpected " in input\nAuthorization: Bearer [hidden]'],
    ['Unexpected " in input; Authorization: Bearer id="k1", sig=" SECRET" status=500', ['k1', 'SECRET'], 'Unexpected " in input; Authorization: Bearer [hidden] status=500'],
    ['Unexpected " in input; password: token="Ym9iOnNlY3I=" status=500', ['Ym9iOnNlY3I='], 'Unexpected " in input; password: [hidden] status=500'],
    ['Error: expected " in input; password=" user:MY_SECRET " rejected.', ['MY_SECRET'], 'Error: expected " in input; password="[hidden]" rejected.'],
    ['{"msg": "Error: unclosed \\" in payload; password: token=\\" SECRET\\""}', ['SECRET'], '{"msg": "Error: unclosed \\" in payload; password: [hidden]"}'],
    ['{"msg": "Error: unclosed \\" in payload; password: token=\\":SECRET\\""}', ['SECRET'], '{"msg": "Error: unclosed \\" in payload; password: [hidden]"}'],
    ['{"msg": "Error: unclosed \\" in payload; Authorization: Bearer id=\\"k1\\", sig=\\" SECRET\\""}', ['k1', 'SECRET'], '{"msg": "Error: unclosed \\" in payload; Authorization: Bearer [hidden]"}'],
    // Enclosing-quote breakout, encoded Bearer meta boundaries, attached : values, encoded + params, and RFC 6265 cookie names.
    ['Failed "Basic Ym9iOnNlY3JldDE=" on "X-Api-Key: MY_SECRET_KEY"', ['Ym9iOnNlY3JldDE=', 'MY_SECRET_KEY'], 'Failed "Basic [hidden]" on "X-Api-Key: [hidden]"'],
    ['Failed "Basic Ym9iOnNlY3JldDE=" rejected with ("password: hunter2_secret")', ['Ym9iOnNlY3JldDE=', 'hunter2_secret'], 'Failed "Basic [hidden]" rejected with ("password: [hidden]")'],
    ['Failed "password: token=" for "Authorization: Token SUPER_SECRET"', ['SUPER_SECRET'], 'Failed "password: [hidden]" for "Authorization: Token [hidden]"'],
    ['{"msg": "Failed \\"Basic Ym9iOnNlY3JldDE=\\" on \\"X-Api-Key: MY_SECRET_KEY\\""}', ['Ym9iOnNlY3JldDE=', 'MY_SECRET_KEY'], '{"msg": "Failed \\"Basic [hidden]\\" on \\"X-Api-Key: [hidden]\\""}'],
    ['Rejected "Basic Ym9iOnNlY3JldDE=" for "https://example.com"', ['Ym9iOnNlY3JldDE='], 'Rejected "Basic [hidden]" for "https://example.com"'],
    ['Bearer id="k1", detail="msg%20Bearer%20tok=\'MY_SECRET\'"', ['k1', 'MY_SECRET'], 'Bearer [hidden], detail="msg%20Bearer%20[hidden]"'],
    ['Bearer id="k1", detail="x%3DBearer%20tok=\'MY_SECRET\'"', ['k1', 'MY_SECRET'], 'Bearer [hidden], detail="x%3DBearer%20[hidden]"'],
    ['password: token="MY_SECRET_TOKEN": 401', ['MY_SECRET_TOKEN'], 'password: [hidden]: 401'],
    ['Bearer token="MY_SECRET_TOKEN": 401', ['MY_SECRET_TOKEN'], 'Bearer [hidden]: 401'],
    ['Authorization: Bearer token="MY_SECRET": "failed"', ['MY_SECRET'], 'Authorization: Bearer [hidden]: "failed"'],
    ['Authorization: Bearer token: "MY_SECRET": 401', ['MY_SECRET'], 'Authorization: Bearer [hidden]: 401'],
    ['password: token= "MY_SECRET": 401', ['MY_SECRET'], 'password: [hidden]: 401'],
    ['Bearer token: "MY_SECRET": 401', ['MY_SECRET'], 'Bearer [hidden]: 401'],
    ['detail="password: token="MY_SECRET_TOKEN": 401"', ['MY_SECRET_TOKEN'], 'detail="password: [hidden]: 401"'],
    ['Unexpected " in input; password: token="MY_SECRET_TOKEN": 401', ['MY_SECRET_TOKEN'], 'Unexpected " in input; password: [hidden]: 401'],
    ['detail="Bearer token="MY_SECRET_TOKEN": 401"', ['MY_SECRET_TOKEN'], 'detail="Bearer [hidden]: 401"'],
    ['Authorization: Bearer "api_key": "SUPER_SECRET"', ['SUPER_SECRET'], 'Authorization: [hidden] "api_key": "[hidden]"'],
    // Bearer meta-key lookahead, whitespace values, spaced =, and encoded delimiter prefixes.
    ['Authorization: Bearer id="k1", detail="Bearer expired", sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer id="k1", detail="foo Bearer bar", sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Bearer id="k1", error="Basic auth failed", sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Bearer [hidden]'],
    ['detail="Bearer id=\\" \\", sig=\\"MY_SECRET\\""', ['MY_SECRET'], 'detail="Bearer [hidden]"'],
    ['Authorization: Bearer id="k1", realm=" ", sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer id="k1", sig = MY_SECRET', ['k1', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['next=https%3A%2F%2Fx%2F%3Fauthorization%3DBearer%20id%3D%22k1%22%2C%20sig%3D%20MY_SECRET', ['k1', 'MY_SECRET'], 'next=https%3A%2F%2Fx%2F%3Fauthorization%3D[hidden]'],
    ['Bearer id="k1", detail="x%28Bearer%20tok=%22MY_SECRET%22"', ['k1', 'MY_SECRET'], 'Bearer [hidden], detail="x%28Bearer%20[hidden]"'],
    ['Bearer id="k1", detail="x%2FBearer%20tok=%22MY_SECRET%22"', ['k1', 'MY_SECRET'], 'Bearer [hidden], detail="x%2FBearer%20[hidden]"'],
    ['Bearer a="1", detail="Bearer token=\\"SECRET\\"", status="500"', ['"1"', 'SECRET'], 'Bearer [hidden], detail="Bearer [hidden]", status="500"'],
    // Enclosing-quote fail-closed, inner unescaped quotes, and glued delimiter boundaries.
    ['Unexpected " in input; password: token="UNCLOSED_SEC', ['UNCLOSED_SEC'], 'Unexpected " in input; password: [hidden]'],
    ['{"msg": "Unexpected \\" in input; password: token=\\"UNCLOSED_SEC"}', ['UNCLOSED_SEC'], '{"msg": "Unexpected \\" in input; password: [hidden]"}'],
    ['Unexpected " in input; password: token="!MY_SECRET" status=500', ['MY_SECRET'], 'Unexpected " in input; password: [hidden] status=500'],
    ['detail="password: token="!MY_SECRET""', ['MY_SECRET'], 'detail="password: [hidden]"'],
    ['detail="password: token=",MY_SECRET""', ['MY_SECRET'], 'detail="password: [hidden]"'],
    ['detail="password: token=".MY_SECRET""', ['MY_SECRET'], 'detail="password: [hidden]"'],
    ['detail="password: token="SECRET"bar"', ['SECRET', 'bar'], 'detail="password: [hidden]"'],
    ['error="Bearer id="k1", sig="SECRET"bar"', ['k1', 'SECRET', 'bar'], 'error="Bearer [hidden]"'],
    ['detail="Bearer a=" SECRET_1 "b"', ['SECRET_1'], 'detail="Bearer [hidden]"'],
    ['password: token="detail="SECRET""', ['SECRET'], 'password: [hidden]'],
    ['password: token="foo, status="SECRET""', ['SECRET'], 'password: [hidden]'],
    ['password: token="MY_SECRET_1, x="MY_SECRET_2""', ['MY_SECRET_1', 'MY_SECRET_2'], 'password: [hidden]'],
    ['password: token="a, b="SECRET""x', ['SECRET'], 'password: [hidden]'],
    ['detail="password: token="foo, x="SECRET""', ['SECRET'], 'detail="password: [hidden]"'],
    ['password: token="MY_SECRET":api_key="SECRET2"', ['MY_SECRET', 'SECRET2'], 'password: [hidden]:api_key="[hidden]"'],
    ['Bearer token="MY_SECRET"|password="SECRET2"', ['MY_SECRET', 'SECRET2'], 'Bearer [hidden]|password="[hidden]"'],
    ['Authorization: Bearer token="MY_SECRET":token="SECRET2"', ['MY_SECRET', 'SECRET2'], 'Authorization: Bearer [hidden]:token="[hidden]"'],
    ['https://example.test/?x=Bearer+id=%22k1%22,+sig=%22MY_SECRET%22&ok=1', ['k1', 'MY_SECRET'], 'https://example.test/?x=Bearer+[hidden]&ok=1'],
    ['https://example.test/?x=Bearer+id=%22MY%20SECRET%22&ok=1', ['MY%20SECRET'], 'https://example.test/?x=Bearer+[hidden]&ok=1'],
    ['https://example.com/?x=Bearer+id%3D%22my%20SECRET%22&ok=1', ['SECRET'], 'https://example.com/?x=Bearer+[hidden]&ok=1'],
    ['Bearer+id%3D%22k1%22,+sig%3D%22MY_SECRET%22', ['k1', 'MY_SECRET'], 'Bearer+[hidden]'],
    ['Bearer+id=%22k1%22,+detail=%22Bad%20Gateway%22', ['k1'], 'Bearer+[hidden],+detail=%22Bad%20Gateway%22'],
    ['Cookie: __Host-sid=" SECRET"; __Secure-tok=" SECRET2"', ['SECRET', 'SECRET2'], 'Cookie: [hidden]'],
    ['Cookie: session=abc; _tok=" MY_SECRET"; path=/', ['MY_SECRET'], 'Cookie: [hidden]'],
    ['{"msg": "Cookie: __Host-sid="}, {"api_key": "SUPER_SECRET"}', ['SUPER_SECRET'], '{"msg": "Cookie: [hidden]"}, {"api_key": "[hidden]"}'],
    ['Unexpected " in input\npassword: token="MY_UNCLOSED_SEC', ['MY_UNCLOSED_SEC'], 'Unexpected " in input\npassword: [hidden]'],
    ['Unexpected " in input\npassword: token="!MY_SECRET" status=500', ['MY_SECRET'], 'Unexpected " in input\npassword: [hidden] status=500'],
    ['Unexpected " in input\nAuthorization: Bearer token="MY_SECRET', ['MY_SECRET'], 'Unexpected " in input\nAuthorization: Bearer [hidden]'],
    ['Unexpected " in input\npassword: token=",SECRET"', ['SECRET'], 'Unexpected " in input\npassword: [hidden]'],
    // Adjacent closing quote "", non-outer structural/numeric secrets, glued key separators, and multiline inter-field gaps.
    ['detail="password: token=" my secret""', ['my secret'], 'detail="password: [hidden]"'],
    ['detail="password: token=" my secret ""', ['my secret'], 'detail="password: [hidden]"'],
    ['detail="Bearer token=" my secret""', ['my secret'], 'detail="Bearer [hidden]"'],
    ['detail="Bearer id="k1", sig=" my secret""', ['k1', 'my secret'], 'detail="Bearer [hidden]"'],
    ['detail="Cookie: sid=" my secret""', ['my secret'], 'detail="Cookie: [hidden]"'],
    ['{"msg": "Error: unclosed \\" in payload; password: token=\\" my secret \\"x"}', ['my secret'], '{"msg": "Error: unclosed \\" in payload; password: [hidden]"}'],
    ['password: token=",123456"', ['123456'], 'password: [hidden]'],
    ['password: token="123456,"', ['123456'], 'password: [hidden]'],
    ['password: token=";123456"', ['123456'], 'password: [hidden]'],
    ['password: token="123,456"', ['123,456'], 'password: [hidden]'],
    ['password: token="123, 456"', ['123, 456'], 'password: [hidden]'],
    ['password: token="true,false"', ['true,false'], 'password: [hidden]'],
    ['Authorization: Bearer token=",123456"', ['123456'], 'Authorization: Bearer [hidden]'],
    ['password: token=":"SECRET"', ['SECRET'], 'password: [hidden]"'],
    ['Cookie: a=",123"; b=OTHER_SECRET', ['123', 'OTHER_SECRET'], 'Cookie: [hidden]'],
    ["password: token=', 123 rb' 'MY_SECRET'", ['123 rb'], "password: [hidden] 'MY_SECRET'"],
    ['password: token="MY_SECRET"/api_key="SECRET2"', ['MY_SECRET', 'SECRET2'], 'password: [hidden]/api_key="[hidden]"'],
    ['Bearer token="MY_SECRET"/api_key="SECRET2"', ['MY_SECRET', 'SECRET2'], 'Bearer [hidden]/api_key="[hidden]"'],
    ['password: token="MY_SECRET".password="SECRET2"', ['MY_SECRET', 'SECRET2'], 'password: [hidden].password="[hidden]"'],
    ['password: token="MY_SECRET"+secret="SECRET2"', ['MY_SECRET', 'SECRET2'], 'password: [hidden]+secret="[hidden]"'],
    ['Authorization: Bearer token="MY_SECRET";api_key="SECRET2"', ['MY_SECRET', 'SECRET2'], 'Authorization: Bearer [hidden];api_key="[hidden]"'],
    ['Authorization: Basic u="MY_SECRET";token="SECRET2"', ['MY_SECRET', 'SECRET2'], 'Authorization: Basic [hidden];token="[hidden]"'],
    ['Authorization: Bearer token="MY_SECRET"!api_key="SECRET2"', ['MY_SECRET', 'SECRET2'], 'Authorization: Bearer [hidden]!api_key="[hidden]"'],
    ['Authorization: Bearer token="MY_SECRET"@token="SECRET2"', ['MY_SECRET', 'SECRET2'], 'Authorization: Bearer [hidden]@token="[hidden]"'],
    ['error="line1\nBasic Ym9iOnNlY3JldDE=" next="hello"', ['Ym9iOnNlY3JldDE='], 'error="line1\nBasic [hidden]" next="hello"'],
    ['...Basic Ym9iOnNlY3JldDE=" next="hello"', ['Ym9iOnNlY3JldDE='], '...Basic [hidden]" next="hello"'],
    // Multi-field JSON / double-escaped JSON / JSONL memoization boundaries, Cookie afterMasked + unclosed quotes, numeric/glued prose gaps, and quoted JSON keys.
    [JSON.stringify({ a: 'Bearer id="k1"', b: 'Bearer id="my id", sig="SUPER_SECRET_KEY"' }), ['k1', 'my id', 'SUPER_SECRET_KEY'], JSON.stringify({ a: 'Bearer [hidden]', b: 'Bearer [hidden]' })],
    [JSON.stringify({ a: 'password: token="ok" status=500', b: 'password: token="SUPER SECRET TOKEN"' }), ['SUPER SECRET TOKEN'], JSON.stringify({ a: 'password: [hidden] status=500', b: 'password: [hidden]' })],
    [JSON.stringify({ a: 'Bearer id="1", detail="unclosed', b: 'Bearer id="2", sig="SUPER_SECRET_TOKEN"' }), ['SUPER_SECRET_TOKEN'], JSON.stringify({ a: 'Bearer [hidden], detail="unclosed', b: 'Bearer [hidden]' })],
    [JSON.stringify({ a: 'password: msg="unclosed', b: 'password: token="my secret" status=500' }), ['my secret'], JSON.stringify({ a: 'password: [hidden]', b: 'password: [hidden] status=500' })],
    [JSON.stringify({ a: 'Bearer x="foo\\', b: 'Bearer id="2", sig="SUPER_SECRET_TOKEN"' }), ['SUPER_SECRET_TOKEN'], JSON.stringify({ a: 'Bearer [hidden]', b: 'Bearer [hidden]' })],
    [JSON.stringify({ body: JSON.stringify({ first: 'Bearer id="k1"', second: 'Bearer id="my id", sig="INNER_SIGNING_SECRET"' }) }), ['k1', 'my id', 'INNER_SIGNING_SECRET'], JSON.stringify({ body: JSON.stringify({ first: 'Bearer [hidden]', second: 'Bearer [hidden]' }) })],
    [`${JSON.stringify({ msg: 'Bearer id="k1"' })}\n${JSON.stringify({ msg: 'Bearer id="my id", sig="LINE2_SECRET_KEY"' })}`, ['k1', 'my id', 'LINE2_SECRET_KEY'], `${JSON.stringify({ msg: 'Bearer [hidden]' })}\n${JSON.stringify({ msg: 'Bearer [hidden]' })}`],
    ['Cookie: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c; token=abc; JSESSIONID=TOP_SECRET_SESSION', ['TOP_SECRET_SESSION', 'SflKxw'], 'Cookie: [hidden]'],
    ["Cookie: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c; password=token=\" my secret \"x; a=\"unclosed; b=' 2'", ['my secret', 'SflKxw'], 'Cookie: [hidden]'],
    ['Authorization: Bearer token="MY_SECRET";foo=1;api_key="SECRET2"', ['MY_SECRET', 'SECRET2'], 'Authorization: Bearer [hidden];api_key="[hidden]"'],
    ['Authorization: Bearer token="MY_SECRET";status=500;api_key="SECRET2"', ['MY_SECRET', 'SECRET2'], 'Authorization: Bearer [hidden];status=500;api_key="[hidden]"'],
    ['detail="Bearer id="123, 456", sig="MY_SECRET""', ['123, 456', 'MY_SECRET'], 'detail="Bearer [hidden]"'],
    ['{"msg": "Error: unclosed \\" in payload; Bearer id=\\"123, 456\\", sig=\\"MY_SECRET\\""}', ['123, 456', 'MY_SECRET'], '{"msg": "Error: unclosed \\" in payload; Bearer [hidden]"}'],
    ['detail="password: token="123, 456""', ['123, 456'], 'detail="password: [hidden]"'],
    ['detail="Bearer id=" my secret "x, sig="TOP_SECRET""', ['my secret', 'TOP_SECRET'], 'detail="Bearer [hidden]"'],
    ['detail="password: token=" my secret "x"', ['my secret'], 'detail="password: [hidden]"'],
    ['token: Bearer "api_key": "SUPER_SECRET"', ['SUPER_SECRET'], 'token: [hidden] "api_key": "[hidden]"'],
    ['password: env: "api_key": "SUPER_SECRET"', ['SUPER_SECRET'], 'password: [hidden] "api_key": "[hidden]"'],
    ['Cookie: a=" SECRET1; b=" SECRET2', ['SECRET1', 'SECRET2'], 'Cookie: [hidden]'],
    ['Cookie: a=" SECRET1; b=" SECRET2; c=SECRET3', ['SECRET1', 'SECRET2', 'SECRET3'], 'Cookie: [hidden]'],
    ['{"msg": "Cookie: a=\\" SECRET1; b=\\" SECRET2"}', ['SECRET1', 'SECRET2'], '{"msg": "Cookie: [hidden]"}'],
    // Unclosed nested quotes before JSON keys, whitespace/punct trailing assignments, closing-punct secrets, glued `_`, enclosing unclosed whitespace, multiline parity, quoted JSON keys, and header/tab boundaries.
    ['{"msg":"upstream failed: password: token=\\"UNCLOSED_SECRET {\\"api_key\\":\\"TOP_SECRET_2\\"}"}', ['UNCLOSED_SECRET', 'TOP_SECRET_2'], '{"msg":"upstream failed: password: [hidden] {\\"api_key\\":\\"[hidden]\\"}"}'],
    ['password: token="UNCLOSED_SECRET {"api_key": "TOP_SECRET_2"}"', ['UNCLOSED_SECRET', 'TOP_SECRET_2'], 'password: [hidden] {"api_key": "[hidden]"}"'],
    ['password: token="{"api_key": "TOP_SECRET_2"}"', ['TOP_SECRET_2'], 'password: [hidden]"{"api_key": "[hidden]"}"'],
    ['password: token="UNCLOSED_SECRET\n"api_key": "TOP_SECRET_2"', ['UNCLOSED_SECRET', 'TOP_SECRET_2'], 'password: [hidden]\n"api_key": "[hidden]"'],
    ['password: token="UNCLOSED_SECRET {"x-api-key": "TOP_SECRET_2"}"', ['UNCLOSED_SECRET', 'TOP_SECRET_2'], 'password: [hidden] {"x-api-key": "[hidden]"}"'],
    ['password: token=" SECRET_VALUE {"api_key": "TOP_SECRET_2"}"', ['SECRET_VALUE', 'TOP_SECRET_2'], 'password: [hidden] {"api_key": "[hidden]"}"'],
    ['password: token=" SECRET_VALUE, api_key=" API_SECRET"', ['SECRET_VALUE', 'API_SECRET'], 'password: [hidden], api_key="[hidden]"'],
    ['password: token=" SECRET_VALUE, api_key=",API_SECRET"', ['SECRET_VALUE', 'API_SECRET'], 'password: [hidden], api_key="[hidden]"'],
    ['{"msg": "password: token=\\" SECRET_VALUE, api_key=\\" API_SECRET\\""}', ['SECRET_VALUE', 'API_SECRET'], '{"msg": "password: [hidden], api_key=\\"[hidden]\\""}'],
    ['Bearer id="k1", sig=" UNCLOSED, api_key=" API_SECRET"', ['k1', 'UNCLOSED', 'API_SECRET'], 'Bearer [hidden]'],
    ['Cookie: a=" SECRET1; b=" SECRET2 PART2"', ['SECRET1', 'SECRET2', 'PART2'], 'Cookie: [hidden]'],
    ['Cookie: a=" SECRET1; b=" SECRET2 PART2"; c=SECRET3', ['SECRET1', 'SECRET2', 'PART2', 'SECRET3'], 'Cookie: [hidden]'],
    ['password: token="password=" status=500', ['password='], 'password: [hidden] status=500'],
    ['password: token="password=" msg="ok"', ['password='], 'password: [hidden] msg="ok"'],
    ['detail="password: token=", MY_SECRET""', ['MY_SECRET'], 'detail="password: [hidden]"'],
    ['detail="Bearer id="k1", sig=", MY_SECRET""', ['k1', 'MY_SECRET'], 'detail="Bearer [hidden]"'],
    ['{"msg": "Error: unclosed \\" in payload; password: token=\\", MY_SECRET\\""}', ['MY_SECRET'], '{"msg": "Error: unclosed \\" in payload; password: [hidden]"}'],
    ['detail="password: token=". MY_SECRET""', ['MY_SECRET'], 'detail="password: [hidden]"'],
    ['detail="password: token="! MY_SECRET""', ['MY_SECRET'], 'detail="password: [hidden]"'],
    ['password: token="MY_SECRET"_api_key="SEC2"', ['MY_SECRET', 'SEC2'], 'password: [hidden]'],
    ['Bearer token="MY_SECRET"_token="SEC2"', ['MY_SECRET', 'SEC2'], 'Bearer [hidden]'],
    ['Authorization: Bearer token="MY_SECRET"_api_key="SEC2"', ['MY_SECRET', 'SEC2'], 'Authorization: Bearer [hidden]'],
    ['password: token="MY_SECRET"_api_key="SEC2"_token="SEC3"', ['MY_SECRET', 'SEC2', 'SEC3'], 'password: [hidden]'],
    ['password: token="foo".MY_SECRET:', ['foo', 'MY_SECRET'], 'password: [hidden]:'],
    ['detail="Bearer id=" MY_SECRET', ['MY_SECRET'], 'detail="Bearer [hidden]'],
    ['Unexpected " in input; Bearer id=" MY_SECRET', ['MY_SECRET'], 'Unexpected " in input; Bearer [hidden]'],
    ['detail="password: token=" MY_SECRET', ['MY_SECRET'], 'detail="password: [hidden]'],
    ['detail="Bearer token=" MY_SECRET', ['MY_SECRET'], 'detail="Bearer [hidden]'],
    ['{"msg": "detail=\\"password: token=\\" MY_SECRET"}', ['MY_SECRET'], '{"msg": "detail=\\"password: [hidden]"}'],
    ['Failed "password: token=" status=500', [], 'Failed "password: [hidden]" status=500'],
    ['Failed "Basic Ym9iOnNlY3JldDE=" rejected with 401', ['Ym9iOnNlY3JldDE='], 'Failed "Basic [hidden]" rejected with 401'],
    ['password: token="my\nSECRET"', ['SECRET'], 'password: [hidden]'],
    ['Authorization: Bearer "tok1\nSECRET"', ['tok1', 'SECRET'], 'Authorization: Bearer [hidden]'],
    ['Bearer id="k1",\nsig="SECRET"', ['k1', 'SECRET'], 'Bearer [hidden]'],
    ['Cookie: a="val1\nval2"; b=SECRET', ['val1', 'val2', 'SECRET'], 'Cookie: [hidden]'],
    ['Authorization: Bearer\nSECRET', ['SECRET'], 'Authorization: Bearer\n[hidden]'],
    ['Authorization: Bearer \n SECRET', ['SECRET'], 'Authorization: Bearer \n [hidden]'],
    ['Authorization:\nBearer SECRET', ['SECRET'], 'Authorization:\nBearer [hidden]'],
    ['Authorization:\nBearer "MY_SECRET"', ['MY_SECRET'], 'Authorization:\nBearer [hidden]'],
    ['Authorization: Bearer\nid="k1", sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Authorization: Bearer\n[hidden]'],
    ['Bearer id="k1", detail="bad\nmsg", sig="SECRET"', ['k1', 'SECRET'], 'Bearer [hidden]'],
    ['Authorization: Digest username="alice",\nresponse="deadbeef"', ['alice', 'deadbeef'], 'Authorization: Digest [hidden]'],
    ['Authorization: OAuth oauth_consumer_key="ck123",\noauth_token="tok456",\noauth_signature="sig789"', ['ck123', 'tok456', 'sig789'], 'Authorization: OAuth [hidden]'],
    ['Authorization: AWS4-HMAC-SHA256 Credential=demo/20260101,\nSignedHeaders=host;x-amz-date,\nSignature=fe5f80f77d5fa3beca038a248ff027d0', ['fe5f80f77d5fa3beca038a248ff027d0'], 'Authorization: AWS4-HMAC-SHA256 [hidden]'],
    ['https://example.com/?token="sec1\nSECRET"&ok=1', ['sec1', 'SECRET'], 'https://example.com/?token=[hidden]&ok=1'],
    ['Authorization: Bearer\nX-Api-Key: SECRET', ['SECRET'], 'Authorization: [hidden]\nX-Api-Key: [hidden]'],
    ['Proxy-Authorization: Bearer\r\nX-Auth-Token: SECRET', ['SECRET'], 'Proxy-Authorization: [hidden]\r\nX-Auth-Token: [hidden]'],
    ['Authorization: Bearer\nCookie: sid=SECRET', ['SECRET'], 'Authorization: [hidden]\nCookie: [hidden]'],
    ['Authorization: Bearer\ntoken: SECRET', ['SECRET'], 'Authorization: [hidden]\ntoken: [hidden]'],
    ['Authorization: Bearer\nHost: "example.com"', [], 'Authorization: [hidden]\nHost: "example.com"'],
    ['Authorization: Bearer\nRetry-After: 5', [], 'Authorization: [hidden]\nRetry-After: 5'],
    ['Authorization: Bearer\ndetail="connection timed out"', [], 'Authorization: [hidden]\ndetail="connection timed out"'],
    ['error: Bearer\ndetail="connection timed out"', [], 'error: Bearer\ndetail="connection timed out"'],
    ['Authorization: myRawSecret\nstatus=503, detail="upstream down"', ['myRawSecret'], 'Authorization: [hidden]\nstatus=503, detail="upstream down"'],
    ['password="unclosed\napi_key="SECRET"', ['SECRET'], 'password=[hidden]\napi_key="[hidden]"'],
    ['password="unclosed\n"api_key": "SECRET"', ['SECRET'], 'password=[hidden]\n"api_key": "[hidden]"'],
    ['foo password="UNCLOSED\nbar api_key="SECRET"', ['UNCLOSED', 'bar', 'SECRET'], 'foo password=[hidden] api_key="[hidden]"'],
    ['foo password="UNCLOSED\nbar "api_key": "SECRET"', ['UNCLOSED', 'bar', 'SECRET'], 'foo password=[hidden] "api_key": "[hidden]"'],
    ['Authorization: Bearer "UNCLOSED\nbar api_key="SECRET"', ['UNCLOSED', 'bar', 'SECRET'], 'Authorization: Bearer [hidden] api_key="[hidden]"'],
    ['https://example.com/?token="UNCLOSED\nbar api_key="SECRET"', ['UNCLOSED', 'bar', 'SECRET'], 'https://example.com/?token=[hidden] api_key="[hidden]"'],
    ['Authorization: Bearer "unclosed\napi_key="SECRET"', ['SECRET'], 'Authorization: Bearer [hidden]\napi_key="[hidden]"'],
    ['https://example.com/?token="unclosed\napi_key="SECRET"', ['SECRET'], 'https://example.com/?token=[hidden]\napi_key="[hidden]"'],
    ['password: "secret": "MYSEC"', ['MYSEC'], 'password: "secret": "[hidden]"'],
    ['password: "api_key": "MYSEC"', ['MYSEC'], 'password: "api_key": "[hidden]"'],
    ['Authorization: "secret": "MYSEC"', ['MYSEC'], 'Authorization: "secret": "[hidden]"'],
    ['{"msg": "password: \\"secret\\": \\"MYSEC\\""}', ['MYSEC'], '{"msg": "password: \\"secret\\": \\"[hidden]\\""}'],
    ['password: "my_pass": 401', ['my_pass'], 'password: "[hidden]": 401'],
    ['Bearer id="k1", detail="x", "sig"="MYSEC"', ['k1', 'MYSEC'], 'Bearer [hidden]'],
    ['Bearer "id"="k1", "sig"="MY_SECRET"', ['k1', 'MY_SECRET'], 'Bearer [hidden]'],
    ['Cookie: a="x"y"; b=SECRET', ['SECRET'], 'Cookie: [hidden]'],
    ['Cookie: a="x"y"; b="z"w"; c=SECRET3', ['SECRET3'], 'Cookie: [hidden]'],
    ['Authorization: Bearer [hidden], sig="MY_SECRET"', ['MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer [hidden], "sig"="MY_SECRET"', ['MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer [hidden], detail="Bad Gateway"', [], 'Authorization: Bearer [hidden], detail="Bad Gateway"'],
    ['Authorization: Bearer\tX-Api-Key: MYSEC', ['MYSEC'], 'Authorization: [hidden]\tX-Api-Key: [hidden]'],
    ['Authorization: Bearer\nBearer SECRET_TOKEN', ['SECRET_TOKEN'], 'Authorization: Bearer\n[hidden]'],
    ['Authorization: Bearer Bearer SECRET_TOKEN', ['SECRET_TOKEN'], 'Authorization: Bearer [hidden]'],
    ['Bearer error="invalid", sig="MY_SECRET"', ['invalid', 'MY_SECRET'], 'Bearer [hidden]'],
    ['Bearer detail="Bearer token=\\"SECRET\\""', ['SECRET'], 'Bearer detail="Bearer [hidden]"'],
    // P0/P1/P2 hardening: Base64-padded nested quotes, pre-redacted quoted tails, duplicate/meta Bearer/Basic tokens, trailing empty "", glued quoted keys, multiline partial continuations, and folded/triple-escaped/Cookie forms.
    [`Authorization: Bearer token="${'Ym9iOnNlY3JldDE='}" {"api_key": "${'SUPER_SECRET_KEY'}"}`, ['Ym9iOnNlY3JldDE=', 'SUPER_SECRET_KEY'], 'Authorization: Bearer [hidden] {"api_key": "[hidden]"}'],
    ['Authorization: Bearer id="Ym9iOnNlY3JldDE=", "api_key": "TOP_SECRET"', ['Ym9iOnNlY3JldDE=', 'TOP_SECRET'], 'Authorization: Bearer [hidden], "api_key": "[hidden]"'],
    [`password: token="${'Ym9iOnNlY3JldDE='}" failed with "api_key": "${'SUPER_SECRET_KEY'}"`, ['Ym9iOnNlY3JldDE=', 'SUPER_SECRET_KEY'], 'password: [hidden] failed with "api_key": "[hidden]"'],
    [JSON.stringify({ msg: `Authorization: Bearer token="${'Ym9iOnNlY3JldDE='}" failed with {"api_key": "${'SUPER_SECRET_KEY'}"}` }), ['Ym9iOnNlY3JldDE=', 'SUPER_SECRET_KEY'], JSON.stringify({ msg: 'Authorization: Bearer [hidden] failed with {"api_key": "[hidden]"}' })],
    [`password: token=" ${'Ym9iOnNlY3JldDE='}" failed with "Bad Gateway"`, ['Ym9iOnNlY3JldDE='], 'password: [hidden] failed with "Bad Gateway"'],
    [`password: token="${'Ym9iOnNlY3JldDE='}" failed with "Bad Gateway"`, ['Ym9iOnNlY3JldDE='], 'password: [hidden] failed with "Bad Gateway"'],
    [`password="${'AKIA'}IOSFODNN7EXAMPLE detail=MY_SECRET_TAIL"`, ['IOSFODNN7', 'MY_SECRET_TAIL'], 'password="[hidden]"'],
    ['cookie="eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature123456 status=TOP_SECRET_COOKIE"', ['signature123456', 'TOP_SECRET_COOKIE'], 'cookie="[hidden]"'],
    [`password="${'ghp_'}1234567890abcdef1234567890abcdef123456 region: MY_SECRET_TAIL"`, ['1234567890abcdef', 'MY_SECRET_TAIL'], 'password="[hidden]"'],
    [`password="${'AKIA'}IOSFODNN7EXAMPLE https://internal.corp/secret-path"`, ['IOSFODNN7', 'internal.corp', 'secret-path'], 'password="[hidden]"'],
    ['failed with Bearer Bearer MY_SUPER_SECRET_TOKEN', ['MY_SUPER_SECRET_TOKEN'], 'failed with Bearer Bearer [hidden]'],
    ['token: Bearer Bearer MY_SUPER_SECRET_TOKEN', ['MY_SUPER_SECRET_TOKEN'], 'token: Bearer [hidden] [hidden]'],
    ['detail="Bearer Bearer MY_SUPER_SECRET_TOKEN"', ['MY_SUPER_SECRET_TOKEN'], 'detail="Bearer Bearer [hidden]"'],
    ['failed with Bearer Basic dXNlcjpwYXNzMTIz', ['dXNlcjpwYXNzMTIz'], 'failed with Bearer Basic [hidden]'],
    ['Basic error:MY_SUPER_SECRET_PASS', ['MY_SUPER_SECRET_PASS'], 'Basic [hidden]'],
    ['Bearer error:MY_SUPER_SECRET_TOKEN', ['MY_SUPER_SECRET_TOKEN'], 'Bearer [hidden]'],
    ['Bearer status=MY_SUPER_SECRET_TOKEN', ['MY_SUPER_SECRET_TOKEN'], 'Bearer [hidden]'],
    ['Basic ok==', ['ok=='], 'Basic [hidden]'],
    ['error: Bearer\nBearer MY_SUPER_SECRET_TOKEN', ['MY_SUPER_SECRET_TOKEN'], 'error: Bearer\nBearer [hidden]'],
    ['Basic Ym9iOnNlY3JldDE=:api_key="SECRET2"', ['Ym9iOnNlY3JldDE=', 'SECRET2'], 'Basic [hidden]:api_key="[hidden]"'],
    ['Basic Ym9iOnNlY3JldDE=: 401', ['Ym9iOnNlY3JldDE='], 'Basic [hidden]: 401'],
    ['password: token="SECRET1" status=500 host=api.example.com retry=3 msg=""', ['SECRET1'], 'password: [hidden] status=500 host=api.example.com retry=3 msg=""'],
    ['Bearer id="k1", detail=""', ['k1'], 'Bearer [hidden], detail=""'],
    ['Bearer id="k1" status=500 retry=3 error=""', ['k1'], 'Bearer [hidden] status=500 retry=3 error=""'],
    [JSON.stringify({ msg: 'password: token="SECRET1" status=500 detail=""' }), ['SECRET1'], JSON.stringify({ msg: 'password: [hidden] status=500 detail=""' })],
    ['password: token="SECRET1"x status=500 detail=""', ['SECRET1'], 'password: [hidden] status=500 detail=""'],
    ['password: token="MY_SECRET"_"api_key":"SEC2"', ['MY_SECRET', 'SEC2'], 'password: [hidden]'],
    ['password: token="MY_SECRET"_"api_key"="SEC2"', ['MY_SECRET', 'SEC2'], 'password: [hidden]'],
    ['password: token="MY_SECRET"_api_key="SEC2"_"token":"SEC3"', ['MY_SECRET', 'SEC2', 'SEC3'], 'password: [hidden]'],
    ['password: token="MY_SECRET"a"api_key":"SEC2"', ['MY_SECRET', 'SEC2'], 'password: [hidden]'],
    ['password: token="MY_SECRET"1"api_key":"SEC2"', ['MY_SECRET', 'SEC2'], 'password: [hidden]'],
    ['Authorization: Bearer "SECRET"_"api_key":"SEC2"', ['SECRET', 'SEC2'], 'Authorization: Bearer [hidden]'],
    ['password: token="MY_SECRET"/"api_key":"SEC2"', ['MY_SECRET', 'SEC2'], 'password: [hidden]/"api_key":"[hidden]"'],
    ['Authorization: Bearer "tok1\ntok2\nRetry-After: 5"', ['tok1', 'tok2'], 'Authorization: Bearer [hidden]\nRetry-After: 5"'],
    ['password="part1\npart2\nRetry-After: 5"', ['part1', 'part2'], 'password=[hidden]\nRetry-After: 5"'],
    ['password="part1\npart2\napi_key=SECRET"', ['part1', 'part2', 'SECRET'], 'password=[hidden]\napi_key=[hidden]"'],
    ['password="part1\npart2', ['part1', 'part2'], 'password=[hidden]'],
    ['password: token="part1\npart2\nRetry-After: 5"', ['part1', 'part2'], 'password: [hidden]\nRetry-After: 5"'],
    ['password: token="part1\npart2', ['part1', 'part2'], 'password: [hidden]'],
    ['https://example.com/?token="sec1\nsec2\nX-Test: 1"&ok=1', ['sec1', 'sec2'], 'https://example.com/?token=[hidden]\nX-Test: 1"&ok=1'],
    ['Cookie: a="val1\nval2\nRetry-After: 5"; b=SECRET', ['val1', 'val2', 'SECRET'], 'Cookie: [hidden]'],
    ['detail="Bearer id=k1, sig=\\"MY_SECRET_SIG\\""', ['k1', 'MY_SECRET_SIG'], 'detail="Bearer [hidden]"'],
    ['https://example.com/?x=Bearer+id=k1,+sig="MY_SECRET_SIG"&ok=1', ['k1', 'MY_SECRET_SIG'], 'https://example.com/?x=Bearer+[hidden]&ok=1'],
    ['Authorization: Bearer a=1, "sig"="MY_SECRET"', ['a=1', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: myRawSecret\nfailed to connect to upstream', ['myRawSecret'], 'Authorization: [hidden]\nfailed to connect to upstream'],
    ['password: env:\nupstream returned 503', ['env:'], 'password: [hidden]\nupstream returned 503'],
    ['{"msg": "Authorization: Bearer ", "next": "world"}', [], '{"msg": "Authorization: [hidden] ", "next": "world"}'],
    ['{"msg": "password: Bearer ", "next": "world"}', [], '{"msg": "password: [hidden] ", "next": "world"}'],
    ['{"msg": "token: Bearer ", "next": "world"}', [], '{"msg": "token: [hidden] ", "next": "world"}'],
    ['password: "api_key"="MY_SECRET"', ['MY_SECRET'], 'password: "api_key"="[hidden]"'],
    ['Authorization: "api_key"="MY_SECRET"', ['MY_SECRET'], 'Authorization: "api_key"="[hidden]"'],
    ['Bearer+%22id%22=%22k1%22,+%22sig%22=%22SECRET%22', ['k1', 'SECRET'], 'Bearer+[hidden]'],
    ['{"msg": "{\\"a\\": \\"{\\\\\\"b\\\\\\": \\\\\\"password: token=\\\\\\\\\\\\\\"my secret\\\\\\\\\\\\\\"\\\\\\"}\\"}"}', ['my secret'], '{"msg": "{\\"a\\": \\"{\\\\\\"b\\\\\\": \\\\\\"password: [hidden]\\\\\\"}\\"}"}'],
    ['Cookie: a=1; "b"="SECRET"; c=SECRET2', ['SECRET', 'SECRET2'], 'Cookie: [hidden]'],
    ['Cookie: "a"="SECRET1"; "b"="SECRET2"', ['SECRET1', 'SECRET2'], 'Cookie: [hidden]'],
    ['Set-Cookie: a="x"; Path=/; HttpOnly; b="SECRET"', ['SECRET'], 'Set-Cookie: [hidden]'],
    ['Authorization: Bearer [hidden]\nsig="MY_SECRET"', ['MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['token:\n  Bearer "SECRET"', ['SECRET'], 'token:\n  Bearer [hidden]'],
    ['error: Bearer\nRetry-After: 5', [], 'error: Bearer\nRetry-After: 5'],
    ['Authorization: Bearer token = MY_SECRET_TOKEN', ['MY_SECRET_TOKEN'], 'Authorization: Bearer [hidden]'],
    ['Bearer password = MY_SECRET', ['MY_SECRET'], 'Bearer password = [hidden]'],
    ['Authorization: Bearer username = alice, response = "deadbeef"', ['alice', 'deadbeef'], 'Authorization: Bearer [hidden]'],
    ['detail="Bearer username = alice, response = \\"deadbeef\\""', ['alice', 'deadbeef'], 'detail="Bearer [hidden]"'],
    ['Authorization: Bearer username = alice', ['alice'], 'Authorization: Bearer [hidden]'],
    ['Bearer username = MY_SECRET', ['MY_SECRET'], 'Bearer [hidden]'],
    ['Bearer status = 500', [], 'Bearer status = 500'],
    ['Authorization: Bearer status = 500', [], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer mytok1234, token="SECRET1", sig="SECRET2"', ['mytok1234', 'SECRET1', 'SECRET2'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer [hidden], token="SEC1", sig="SEC2"', ['SEC1', 'SEC2'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer [hidden], api_key="x"', ['"x"'], 'Authorization: Bearer [hidden], api_key="[hidden]"'],
    ['Authorization: Bearer tok12345;MY_SECRET_PART2;api_key="SECRET3"', ['tok12345', 'MY_SECRET_PART2', 'SECRET3'], 'Authorization: Bearer [hidden];api_key="[hidden]"'],
    [`password: ${'ghp'}_1234567890abcdef|MY_SECRET_PART2|api_key="SECRET3"`, ['1234567890abcdef', 'MY_SECRET_PART2', 'SECRET3'], 'password: [hidden]|api_key="[hidden]"'],
    ['Authorization: Bearer tok12345;password=SECRET2;api_key="SECRET3"', ['tok12345', 'SECRET2', 'SECRET3'], 'Authorization: Bearer [hidden];password=[hidden];api_key="[hidden]"'],
    ['Authorization:\n  "MY_SECRET_TOKEN"', ['MY_SECRET_TOKEN'], 'Authorization:\n  "[hidden]"'],
    ['Proxy-Authorization:\r\n  "Token MY_SECRET_TOKEN"', ['MY_SECRET_TOKEN'], 'Proxy-Authorization:\r\n  "Token [hidden]"'],
    ["Authorization:\n  'MY_SECRET'", ['MY_SECRET'], "Authorization:\n  '[hidden]'"],
    ['Authorization:\n  token="SEC1", sig="SEC2"', ['SEC1', 'SEC2'], 'Authorization:\n  [hidden]'],
    ['Authorization: Bearer\n  token="SEC1", sig="SEC2"', ['SEC1', 'SEC2'], 'Authorization: Bearer\n  [hidden]'],
    ['Authorization: Bearer\n  detail="ok", sig="SEC2"', ['SEC2'], 'Authorization: Bearer\n  [hidden]'],
    ['Authorization: Digest\n  detail="ok", response="deadbeef"', ['deadbeef'], 'Authorization: Digest\n  [hidden]'],
    [JSON.stringify(JSON.stringify({ msg: 'token=\\"MY_SECRET\\"' })), ['MY_SECRET'], JSON.stringify(JSON.stringify({ msg: 'token=\\"[hidden]\\"' }))],
    [JSON.stringify(JSON.stringify({ msg: '\\"token\\":\\"MY_SECRET\\"' })), ['MY_SECRET'], JSON.stringify(JSON.stringify({ msg: '\\"token\\":\\"[hidden]\\"' }))],
    [JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify({ token: 'MY_SECRET' })))), ['MY_SECRET'], JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify({ token: '[hidden]' }))))],
    ['Authorization: Bearer id="k1",\n  token="SEC1", sig="SEC2"', ['k1', 'SEC1', 'SEC2'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer [hidden]\n  token="SEC1", sig="SEC2"', ['SEC1', 'SEC2'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer [hidden]\n  detail="ok", sig="SEC2"', ['SEC2'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer [hidden]\n  detail="ok"', [], 'Authorization: Bearer [hidden]\n  detail="ok"'],
    ['Authorization: Bearer [hidden]\ntoken="SEC1"', ['SEC1'], 'Authorization: Bearer [hidden]\ntoken="[hidden]"'],
    ['Authorization: Digest username="alice",\nstatus=500, detail="Bad Gateway"', ['alice'], 'Authorization: Digest [hidden],\nstatus=500, detail="Bad Gateway"'],
    ['Authorization: Bearer id="k1",\nstatus=500, host="api.example.com"', ['k1'], 'Authorization: Bearer [hidden],\nstatus=500, host="api.example.com"'],
    ['Set-Cookie: sid=SECRET1; Expires=Wed, 21 Oct 2015 07:28:00 GMT; sid2=SECRET2', ['SECRET1', 'SECRET2'], 'Set-Cookie: [hidden]'],
    ['Set-Cookie: sid=SECRET1; Expires=Wed, 21 Oct 2015 07:28:00 GMT; HttpOnly; Path=/', ['SECRET1'], 'Set-Cookie: [hidden]; Expires=Wed, 21 Oct 2015 07:28:00 GMT; HttpOnly; Path=/'],
    ['Set-Cookie: sid=" SECRET1"; Expires=Wed, 21 Oct 2015 07:28:00 GMT; sid2=" SECRET2"', ['SECRET1', 'SECRET2'], 'Set-Cookie: [hidden]'],
    ['Set-Cookie: sid=SECRET1; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Path=/; HttpOnly; Secure; SameSite=Strict; Priority=High; Domain=example.com; Max-Age=3600; sid2=SECRET2', ['SECRET1', 'SECRET2'], 'Set-Cookie: [hidden]'],
    ['SyntaxError: bad token="abc\n    at parseConfig (config.js:10:5)\n    at main (index.js:20:3)', ['abc'], 'SyntaxError: bad token=[hidden]\n    at parseConfig (config.js:10:5)\n    at main (index.js:20:3)'],
    ['GET /ws?token="unclosed failed\nretrying later', ['unclosed'], 'GET /ws?token=[hidden] failed\nretrying later'],
    ['Authorization: Bearer cred= k1, sig= MY_SECRET', ['k1', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer username= alice', ['alice'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Basic realm= prod, response= MY_SECRET', ['prod', 'MY_SECRET'], 'Authorization: Basic [hidden]'],
    ['detail="Bearer cred= k1, sig= MY_SECRET"', ['k1', 'MY_SECRET'], 'detail="Bearer [hidden]"'],
    ['Bearer status= 500', [], 'Bearer status= 500'],
    ['Authorization: Bearer status= 500', [], 'Authorization: Bearer [hidden]'],
    [`password: ${'sk'}-1234567890abcdef123456;MY_SECRET2;api_key="SEC3"`, ['1234567890abcdef123456', 'MY_SECRET2', 'SEC3'], 'password: [hidden];api_key="[hidden]"'],
    ['password: RAWPASS;api_key="SEC3"', ['RAWPASS', 'SEC3'], 'password: [hidden];api_key="[hidden]"'],
    ['password: RAWPASS|api_key="SEC3"', ['RAWPASS', 'SEC3'], 'password: [hidden]|api_key="[hidden]"'],
    ['password: RAWPASS:api_key="SEC3"', ['RAWPASS', 'SEC3'], 'password: [hidden]:api_key="[hidden]"'],
    ['Authorization: Bearer tok1234:MY_SECRET2:api_key="SEC3"', ['tok1234', 'MY_SECRET2', 'SEC3'], 'Authorization: Bearer [hidden]:api_key="[hidden]"'],
    ['password: RAWPASS:"api_key":"SEC3"', ['RAWPASS', 'SEC3'], 'password: [hidden]:"api_key":"[hidden]"'],
    [`Authorization: Bearer ${'sk'}-1234567890abcdef123456, sig="MY_SECRET"`, ['1234567890abcdef123456', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer "tok1234", sig="MY_SECRET"', ['tok1234', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer [secret:foo], sig="MY_SECRET"', ['MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer [redacted:api_key], sig="MY_SECRET"', ['MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer myrawtoken, sig="MY_SECRET"', ['myrawtoken', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer id="k1", detail="unclosed\nsig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Bearer id="k1", detail="unclosed\nsig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Bearer [hidden]'],
    ['https://x/?authorization=Bearer\nX-Api-Key: MY_SECRET', ['MY_SECRET'], 'https://x/?authorization=[hidden]\nX-Api-Key: [hidden]'],
    ['https://x/?authorization=Bearer%20\nX-Api-Key: MY_SECRET', ['MY_SECRET'], 'https://x/?authorization=[hidden]\nX-Api-Key: [hidden]'],
    ['https://x/?authorization=Bearer+\nX-Api-Key: MY_SECRET', ['MY_SECRET'], 'https://x/?authorization=[hidden]\nX-Api-Key: [hidden]'],
    ['https://x/?token=\nX-Api-Key: MY_SECRET', ['MY_SECRET'], 'https://x/?token=\nX-Api-Key: [hidden]'],
    ['Cookie: "sid"=" SECRET1"; "csrf"=" SECRET2"', ['SECRET1', 'SECRET2'], 'Cookie: [hidden]'],
    ['Cookie: "sid"=",SECRET1"; b=SECRET2', ['SECRET1', 'SECRET2'], 'Cookie: [hidden]'],
    ['Set-Cookie: "__Host-sid"=" SECRET1"; Path=/; HttpOnly; "b"="SECRET2"', ['SECRET1', 'SECRET2'], 'Set-Cookie: [hidden]'],
    ['{"msg": "Cookie: \\"sid\\"=\\" SECRET1\\"; csrf=SECRET2"}', ['SECRET1', 'SECRET2'], '{"msg": "Cookie: [hidden]"}'],
    ["Cookie: 'sid'='SECRET1'; 'csrf'='SECRET2'", ['SECRET1', 'SECRET2'], 'Cookie: [hidden]'],
    ['{"msg": "Cookie: a=", "next": "world"}', [], '{"msg": "Cookie: [hidden]", "next": "world"}'],
    ['Set-Cookie: a=1;\nExpires=Wed, 21 Oct 2015 07:28:00 GMT; b=REAL_SECRET', ['REAL_SECRET'], 'Set-Cookie: [hidden]'],
    ['Cookie: a=1;\nb=REAL_SECRET', ['REAL_SECRET'], 'Cookie: [hidden]'],
    ['Cookie: a=1;\nHost: example.com', [], 'Cookie: [hidden];\nHost: example.com'],
    ['Set-Cookie: a=1; Expires=Wed, 21 Oct 2015 07:28:00 GMT\nX-Api-Key: MY_SECRET; b=1', ['MY_SECRET'], 'Set-Cookie: [hidden]; Expires=Wed, 21 Oct 2015 07:28:00 GMT\nX-Api-Key: [hidden]; b=1'],
    ['a=1\ftoken=MY_SECRET', ['MY_SECRET'], 'a=1\ftoken=[hidden]'],
    ['a=1\vtoken=MY_SECRET', ['MY_SECRET'], 'a=1\vtoken=[hidden]'],
    [`Set-Cookie: a=1; ${'HttpOnly; '.repeat(25)}b=REAL_SECRET`, ['REAL_SECRET'], 'Set-Cookie: [hidden]'],
    [JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify({ msg: 'password: token="MY SECRET" status=500' })))), ['MY SECRET'], JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify({ msg: 'password: [hidden] status=500' }))))],
    [JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify({ token: 'MY_SECRET' }))))), ['MY_SECRET'], JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify({ token: '[hidden]' })))))],
    ['Authorization:\n"REAL_SECRET"', ['REAL_SECRET'], 'Authorization:\n"[hidden]"'],
    ['token:\n  REAL_SECRET', ['REAL_SECRET'], 'token:\n  [hidden]'],
    ['password:\n  "REAL_SECRET"', ['REAL_SECRET'], 'password:\n  "[hidden]"'],
    ['Authorization: MyScheme\n  REAL_SECRET', ['REAL_SECRET'], 'Authorization: [hidden]'],
    ['non-credential detail="foo" and status=500', [], 'non-credential detail="foo" and status=500'],
    // Round-7 P1/P2 hardening: iterative glued chains, Digest/Bearer newline continuations, token=[hidden]; O(N), quoted/multiline Set-Cookie & Cookie, line-2 collision cut, and %0A/%09 Bearer query breaks.
    ['password: a=" "_k=a=" "_k=SUPER_SECRET_3', ['SUPER_SECRET_3'], 'password: [hidden]'],
    ['Bearer a=" "_k=a=" "_k=SUPER_SECRET_3', ['SUPER_SECRET_3'], 'Bearer [hidden]'],
    [`${'token=[hidden];'.repeat(5)}token=SEC`, ['SEC'], `${'token=[hidden];'.repeat(5)}token=[hidden]`],
    [`Authorization: Digest username="a"\n response="${'MY_SUPER_SECRET_9999'}"`, ['MY_SUPER_SECRET_9999'], 'Authorization: Digest [hidden]'],
    [`Authorization: Digest username="a"\r\n\tresponse="${'MY_SUPER_SECRET_9999'}"`, ['MY_SUPER_SECRET_9999'], 'Authorization: Digest [hidden]'],
    ['Authorization: Digest username="a"\nstatus=500\ndetail="Bad Gateway"', [], 'Authorization: Digest [hidden]\nstatus=500\ndetail="Bad Gateway"'],
    ['Authorization: Bearer\n  detail="x"\n  sig="SEC2"', ['SEC2'], 'Authorization: Bearer\n  [hidden]'],
    ['Authorization: Bearer\n  detail="x"\n  status=500\n  sig="SEC2"', ['SEC2'], 'Authorization: Bearer\n  [hidden]'],
    ['Authorization:\n  detail="x"\n  sig="SEC2"', ['SEC2'], 'Authorization:\n  [hidden]'],
    ['Authorization: Bearer\nstatus=500\ndetail="Bad Gateway"', [], 'Authorization: [hidden]\nstatus=500\ndetail="Bad Gateway"'],
    ['Authorization: Bearer\n  detail="Bad Gateway"', [], 'Authorization: [hidden]\n  detail="Bad Gateway"'],
    ['Authorization: Bearer\n  detail="x"\nX-Api-Key: SEC3', ['SEC3'], 'Authorization: [hidden]\n  detail="x"\nX-Api-Key: [hidden]'],
    ['Set-Cookie: a=SEC1; Expires="Wed, 21 Oct 2015 07:28:00 GMT"; b=SEC2', ['SEC1', 'SEC2'], 'Set-Cookie: [hidden]'],
    ['{"msg":"Set-Cookie: sid=SEC1; Expires=\\"Wed, 21 Oct 2015 07:28:00 GMT\\"; sid2=SEC2"}', ['SEC1', 'SEC2'], '{"msg":"Set-Cookie: [hidden]"}'],
    ['Set-Cookie: a=SEC1; Expires=Wed, 21 Oct 2015\n07:28:00 GMT; b=SEC2', ['SEC1', 'SEC2'], 'Set-Cookie: [hidden]'],
    ['Set-Cookie: a=SEC1; Expires="Wed, 21 Oct 2015 07:28:00 GMT"; HttpOnly; Path=/', ['SEC1'], 'Set-Cookie: [hidden]; Expires="Wed, 21 Oct 2015 07:28:00 GMT"; HttpOnly; Path=/'],
    ['Set-Cookie: a=SEC1; Path=/\n; b=SEC2', ['SEC1', 'SEC2'], 'Set-Cookie: [hidden]'],
    ['Set-Cookie: a=SEC1; Path=/; HttpOnly\n; b=SEC2', ['SEC1', 'SEC2'], 'Set-Cookie: [hidden]'],
    ['Cookie: a="line1\nline2\nstatus=500\nline3"; b=SEC2', ['line1', 'SEC2'], 'Cookie: [hidden]'],
    ['Cookie: a="line1\nline2\nRetry-After: 5\n"; b=SEC2', ['line1', 'SEC2'], 'Cookie: [hidden]'],
    ['Cookie: a="x"\n; b=SEC2', ['SEC2'], 'Cookie: [hidden]'],
    ['Set-Cookie: a=SEC1; Expires=Wed, 21 Oct 2015\nX-Api-Key: MY_SECRET; b=1', ['SEC1', 'MY_SECRET'], 'Set-Cookie: [hidden]; Expires=Wed, 21 Oct 2015\nX-Api-Key: [hidden]; b=1'],
    ['token="SEC1\nSEC2 password="SEC3"', ['SEC1', 'SEC2', 'SEC3'], 'token=[hidden] password="[hidden]"'],
    ['token="SEC1\nline2 password="SEC3"', ['SEC1', 'line2', 'SEC3'], 'token=[hidden] password="[hidden]"'],
    ['token="SEC1\nSEC2, password="SEC3"', ['SEC1', 'SEC2', 'SEC3'], 'token=[hidden], password="[hidden]"'],
    ['token="SEC1\nSEC2 "api_key": "SEC3"', ['SEC1', 'SEC2', 'SEC3'], 'token=[hidden] "api_key": "[hidden]"'],
    ['token="SEC1\nline2\nSEC3 password="SEC4"', ['SEC1', 'line2', 'SEC3', 'SEC4'], 'token=[hidden] password="[hidden]"'],
    ['https://example.com/?x=Bearer%20id%3D%22k1%22%0Asig%3D%22MY_SECRET%22&ok=1', ['k1', 'MY_SECRET'], 'https://example.com/?x=Bearer%20[hidden]&ok=1'],
    ['https://example.com/?x=Bearer%20id%3D%22k1%22%09sig%3D%22MY_SECRET%22&ok=1', ['k1', 'MY_SECRET'], 'https://example.com/?x=Bearer%20[hidden]&ok=1'],
    ['https://example.com/?x=Bearer%20id%3D%22k1%22%0D%0Asig%3D%22MY_SECRET%22&ok=1', ['k1', 'MY_SECRET'], 'https://example.com/?x=Bearer%20[hidden]&ok=1'],
    ['https://example.com/?x=Bearer%20id%3D%22k1%22%0Adetail%3D%22ok%22%0Asig%3D%22MY_SECRET%22&ok=1', ['k1', 'MY_SECRET'], 'https://example.com/?x=Bearer%20[hidden]&ok=1'],
    ['https://example.com/?x=Bearer%20id%3D%22k1%22%0Astatus%3D500&ok=1', ['k1'], 'https://example.com/?x=Bearer%20[hidden]%0Astatus%3D500&ok=1'],
    ['https://example.com/?x=Bearer+id=%22k1%22%0Asig=%22MY_SECRET%22&ok=1', ['k1', 'MY_SECRET'], 'https://example.com/?x=Bearer+[hidden]&ok=1'],
    // Round-8 P1/P2 hardening: semicolon-free Cookie Expires O(N) + quoted-attr leak guard, encoded query / query auth next-header boundaries, glued `_`/digit/`[hidden]` assignments (tight & spaced) + Bearer/Basic parity, and folded multiline JSON/prose boundaries.
    ['Cookie: Path=/ a="b; Cookie=Secure; sid=MY_SECRET"', ['MY_SECRET'], 'Cookie: [hidden] a="b; Cookie=[hidden]"'],
    ['Cookie: Secure; Expires=Wed\nfoo a="b; Cookie=Secure; sid=MY_SECRET"', ['MY_SECRET'], 'Cookie: [hidden]; Expires=Wed\nfoo a="b; Cookie=[hidden]"'],
    ['Cookie: Expires=Wed a="b; Cookie=Expires=Thu; sid=MY_SECRET"', ['MY_SECRET'], 'Cookie: [hidden] a="b; Cookie=[hidden]"'],
    ['Cookie: Path="/a;b"; sid=MY_SECRET', ['MY_SECRET'], 'Cookie: [hidden]'],
    ['next=https%3A%2F%2Fx%2F%3Ftoken%3D\nX-Api-Key: MY_SECRET', ['MY_SECRET'], 'next=https%3A%2F%2Fx%2F%3Ftoken%3D\nX-Api-Key: [hidden]'],
    ['next=https%3A%2F%2Fx%2F%3Ftoken%3D%0AX-Api-Key: MY_SECRET', ['MY_SECRET'], 'next=https%3A%2F%2Fx%2F%3Ftoken%3D%0AX-Api-Key: [hidden]'],
    ['next=https%3A%2F%2Fx%2F%3Ftoken%3D%20X-Api-Key: MY_SECRET', ['MY_SECRET'], 'next=https%3A%2F%2Fx%2F%3Ftoken%3D%20X-Api-Key: [hidden]'],
    ['next=https%3A%2F%2Fx%2F%3Ftoken%3D+X-Api-Key: MY_SECRET', ['MY_SECRET'], 'next=https%3A%2F%2Fx%2F%3Ftoken%3D+X-Api-Key: [hidden]'],
    ['next=https%3A%2F%2Fx%2F%3Ftoken%3Dabc+X-Api-Key: MY_SECRET', ['abc', 'MY_SECRET'], 'next=https%3A%2F%2Fx%2F%3Ftoken%3D[hidden]+X-Api-Key: [hidden]'],
    ['https://x/?authorization=Bearer X-Api-Key: MY_SECRET', ['MY_SECRET'], 'https://x/?authorization=[hidden] X-Api-Key: [hidden]'],
    ['https://x/?authorization=Bearer%20X-Api-Key: MY_SECRET', ['MY_SECRET'], 'https://x/?authorization=[hidden]%20X-Api-Key: [hidden]'],
    ['https://x/?authorization=Bearer+Cookie: sid=MY_SECRET', ['MY_SECRET'], 'https://x/?authorization=[hidden]+Cookie: [hidden]'],
    ['https://x/?authorization=Bearer\tX-Api-Key: MY_SECRET', ['MY_SECRET'], 'https://x/?authorization=[hidden]\tX-Api-Key: [hidden]'],
    [`password: ${'ghp'}_${'12345678901234567890'}_api_key="SEC3"`, ['SEC3'], 'password: [hidden]'],
    [`password: ${'xoxb'}-1234-abcdefgh_api_key="SEC3"`, ['SEC3'], 'password: [hidden]'],
    ['password: [hidden]_api_key="SEC3"', ['SEC3'], 'password: [hidden]'],
    ['password: 123456_api_key="SEC3"', ['SEC3'], 'password: [hidden]'],
    ['Authorization: Bearer 123456_api_key="SEC3"', ['SEC3'], 'Authorization: Bearer [hidden]'],
    [`Authorization: Bearer ${'ghp'}_${'12345678901234567890'}_api_key="SEC3"`, ['SEC3'], 'Authorization: Bearer [hidden]'],
    ['password: [hidden]_api_key = "SEC3"', ['SEC3'], 'password: [hidden]'],
    ['password: 123456_api_key = "SEC3"', ['SEC3'], 'password: [hidden]'],
    ['password: [hidden]_api_key: "SEC3"', ['SEC3'], 'password: [hidden]'],
    ['password: [hidden]_api_key = SEC3', ['SEC3'], 'password: [hidden]'],
    ['password: [hidden]_api_key: SEC3', ['SEC3'], 'password: [hidden]'],
    ['Authorization: Bearer 123456_api_key = "SEC3"', ['SEC3'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer 123456_api_key: "SEC3"', ['SEC3'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer 123456_api_key = SEC3', ['SEC3'], 'Authorization: Bearer [hidden]'],
    [`Authorization: Bearer ${'ghp'}_${'12345678901234567890'}_api_key = "SEC3"`, ['SEC3'], 'Authorization: Bearer [hidden]'],
    ['password: foo|status="ok"', ['foo'], 'password: [hidden]|status="ok"'],
    ['password: foo|status = "ok"', ['foo'], 'password: [hidden]|status = "ok"'],
    ['missing token:\n"detail": "connection refused"', [], 'missing token:\n"detail": "connection refused"'],
    ['missing token:\n"api_key": "SEC3"', ['SEC3'], 'missing token:\n"api_key": "[hidden]"'],
    ['missing password:\nconnection refused', [], 'missing password:\nconnection refused'],
    // Round-9 P1/P2 hardening: partial multiline quoted Cookie attr failRange isolation, strict OUTER_META_KEYS in isBenignAfterMaskedGap, and folded comma-led auth-param continuations.
    ['Cookie: a=1; HttpOnly; Path="x\nerr Cookie: b=2; HttpOnly; session=SUPERSECRET', ['SUPERSECRET'], 'Cookie: [hidden]; HttpOnly; Path="x\nerr Cookie: [hidden]'],
    ['Set-Cookie: a=1; Secure; Path="x\nerr Set-Cookie: b=2; HttpOnly; sid=SUPERSECRET', ['SUPERSECRET'], 'Set-Cookie: [hidden]; Secure; Path="x\nerr Set-Cookie: [hidden]'],
    ['Cookie: a=1; Expires="x\nerr Cookie: b=2; Expires=Thu; sid=SUPERSECRET', ['SUPERSECRET'], 'Cookie: [hidden]; Expires="x\nerr Cookie: [hidden]'],
    ['Authorization: Bearer tok12345;sig=SUPERSECRET;api_key=SEC3', ['tok12345', 'SUPERSECRET', 'SEC3'], 'Authorization: Bearer [hidden];api_key=[hidden]'],
    [`password: ${'ghp'}_${'1234567890abcdef1234567890abcdef123456'};signature=SUPERSECRET;api_key=SEC3`, ['SUPERSECRET', 'SEC3'], 'password: [hidden];api_key=[hidden]'],
    ['Authorization: Digest username="alice"\n, response="MY_SECRET_HASH"', ['alice', 'MY_SECRET_HASH'], 'Authorization: Digest [hidden]'],
    ['Authorization: Bearer id="k1"\r\n  , sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Bearer id="k1"\n, sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Bearer [hidden]'],
    ['Authorization: Bearer\n, sig="MY_SECRET"', ['MY_SECRET'], 'Authorization: Bearer\n[hidden]'],
    ['Authorization: Bearer \n, id="k1", sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Authorization: Bearer \n[hidden]'],
    ['Authorization: Bearer\n, detail="Bad Gateway"', [], 'Authorization: [hidden]\n, detail="Bad Gateway"'],
    ['https://example.com/?x=Bearer+id=%22k1%22%0A,+sig=%22MY_SECRET%22&ok=1', ['k1', 'MY_SECRET'], 'https://example.com/?x=Bearer+[hidden]&ok=1'],
    ['https://example.com/?authorization=Bearer%20id%3D%22k1%22%0A%2C%20sig%3D%22MY_SECRET%22&ok=1', ['k1', 'MY_SECRET'], 'https://example.com/?authorization=[hidden]&ok=1'],
    ['Error: missing password:\nConnection refused by upstream', [], 'Error: missing password:\nConnection refused by upstream'],
    ['Error: expected Bearer\nConnection refused by upstream', [], 'Error: expected Bearer\nConnection refused by upstream'],
    // Round-10 P1/P2 hardening: unclosed leading-space direct/JSON/Bearer/Digest/query quotes, unindented multiline non-Authorization parity, 4/5/6/9/11-backslash quote delimiters, and URL query leading-space quoted credentials.
    ['password: " SUPER_SECRET_123', ['SUPER_SECRET_123'], 'password: "[hidden]'],
    ['password=" MY_UNCLOSED_SEC', ['MY_UNCLOSED_SEC'], 'password="[hidden]'],
    ['{"msg": "password: \\" MY_UNCLOSED_SEC", "ok": 1}', ['MY_UNCLOSED_SEC'], '{"msg": "password: \\"[hidden]", "ok": 1}'],
    ['{"msg": "password: ", "safe": "ok"}', [], '{"msg": "password: ", "safe": "ok"}'],
    ['{"msg": "password: ", "api_key": "SECRET"}', ['SECRET'], '{"msg": "password: ", "api_key": "[hidden]"}'],
    ['{"msg": "password:\n", "ok": 1}', [], '{"msg": "password:\n", "ok": 1}'],
    ['password: " api_key="SECRET1"', ['SECRET1'], 'password: " api_key="[hidden]"'],
    ['password: " MYSEC1 api_key="SECRET2"', ['MYSEC1', 'SECRET2'], 'password: [hidden] api_key="[hidden]"'],
    ['password: " "api_key": "SEC"', ['SEC'], 'password: " "api_key": "[hidden]"'],
    ['password: " \nSUPER_SECRET_123', ['SUPER_SECRET_123'], 'password: [hidden]'],
    ['password: " \nconnection refused', [], 'password: " \nconnection refused'],
    ['Authorization: Bearer " MY_UNCLOSED_SEC', ['MY_UNCLOSED_SEC'], 'Authorization: Bearer [hidden]'],
    ['{"msg": "Authorization: Bearer \\" MY_UNCLOSED_SEC", "ok": 1}', ['MY_UNCLOSED_SEC'], '{"msg": "Authorization: Bearer [hidden]", "ok": 1}'],
    ['Unexpected " in input; Authorization: Bearer " MY_UNCLOSED_SEC', ['MY_UNCLOSED_SEC'], 'Unexpected " in input; Authorization: Bearer [hidden]'],
    ['Unexpected " in input; Authorization: Bearer " MY_SECRET"', ['MY_SECRET'], 'Unexpected " in input; Authorization: Bearer [hidden]'],
    ['Authorization: Digest username="alice", response=" MY_UNCLOSED_SEC', ['alice', 'MY_UNCLOSED_SEC'], 'Authorization: Digest [hidden]'],
    ['token: Bearer " MY_UNCLOSED_SEC', ['MY_UNCLOSED_SEC'], 'token: Bearer [hidden]'],
    ['password: env: " MY_UNCLOSED_SEC', ['MY_UNCLOSED_SEC'], 'password: [hidden]'],
    ['detail="password: " status=500', [], 'detail="password: " status=500'],
    ['Failed "password: " with error', [], 'Failed "password: " with error'],
    ['Failed "password: " Connection refused', [], 'Failed "password: " Connection refused'],
    ['Failed "Authorization: Bearer " with error', [], 'Failed "Authorization: [hidden] " with error'],
    ['Failed "Authorization: Bearer " with "error"', [], 'Failed "Authorization: [hidden] " with "error"'],
    ['detail="Authorization: Bearer " status=500', [], 'detail="Authorization: [hidden] " status=500'],
    ['password:\n"SUPER_SECRET_123"', ['SUPER_SECRET_123'], 'password:\n"[hidden]"'],
    ['password:\nSUPER_SECRET_123', ['SUPER_SECRET_123'], 'password:\n[hidden]'],
    ['token=\nSUPER_SECRET_123', ['SUPER_SECRET_123'], 'token=\n[hidden]'],
    ['token=\n"SUPER_SECRET_123"', ['SUPER_SECRET_123'], 'token=\n"[hidden]"'],
    ['password:\n" SUPER_SECRET_123', ['SUPER_SECRET_123'], 'password:\n"[hidden]'],
    ['Authorization:\nSUPER_SECRET_123', ['SUPER_SECRET_123'], 'Authorization:\n[hidden]'],
    ['Authorization:\nconnection refused', [], 'Authorization:\nconnection refused'],
    ['Authorization:\nConnection refused by upstream', [], 'Authorization:\nConnection refused by upstream'],
    ['token:\nBearer mysecret', ['mysecret'], 'token:\nBearer [hidden]'],
    ['token=\\\\\\\\"SUPER_SECRET_123\\\\\\\\"', ['SUPER_SECRET_123'], 'token=\\\\\\\\"[hidden]\\\\\\\\"'],
    ['token=\\\\\\\\\\"SUPER_SECRET_123\\\\\\\\\\"', ['SUPER_SECRET_123'], 'token=\\\\\\\\\\"[hidden]\\\\\\\\\\"'],
    ['token=\\\\\\\\\\\\"SUPER_SECRET_123\\\\\\\\\\\\"', ['SUPER_SECRET_123'], 'token=\\\\\\\\\\\\"[hidden]\\\\\\\\\\\\"'],
    ['token=\\\\\\\\"SUPER_SECRET_123', ['SUPER_SECRET_123'], 'token=\\\\\\\\"[hidden]'],
    ['token=\\\\\\\\" SUPER_SECRET_123', ['SUPER_SECRET_123'], 'token=\\\\\\\\"[hidden]'],
    [JSON.stringify('token=\\\\"SUPER_SECRET_123\\\\"'), ['SUPER_SECRET_123'], JSON.stringify('token=\\\\"[hidden]\\\\"')],
    [JSON.stringify(JSON.stringify('token=\\\\"SUPER_SECRET_123\\\\"')), ['SUPER_SECRET_123'], JSON.stringify(JSON.stringify('token=\\\\"[hidden]\\\\"'))],
    [JSON.stringify('token=\\\\\\\\"SUPER_SECRET_123\\\\\\\\"'), ['SUPER_SECRET_123'], JSON.stringify('token=\\\\\\\\"[hidden]\\\\\\\\"')],
    ['{"msg": "token=\\\\\\\\", "ok": 1}', [], '{"msg": "token=[hidden]", "ok": 1}'],
    ['{"msg":"token=\\\\","a":"\\\\"}', [], '{"msg":"token=\\\\","a":"\\\\"}'],
    [JSON.stringify('{"msg":"token=\\\\","a":"\\\\"}'), [], JSON.stringify('{"msg":"token=\\\\","a":"\\\\"}')],
    ['password: token=\\\\\\\\"SUPER_SECRET_123\\\\\\\\"', ['SUPER_SECRET_123'], 'password: [hidden]'],
    ['Cookie: sid=\\\\\\\\"SUPER_SECRET_123\\\\\\\\"; b=SEC2', ['SUPER_SECRET_123', 'SEC2'], 'Cookie: [hidden]'],
    ['Authorization: Bearer \\\\\\\\"SUPER_SECRET_123\\\\\\\\"', ['SUPER_SECRET_123'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer id=\\\\\\\\"SUPER_SECRET_123\\\\\\\\"', ['SUPER_SECRET_123'], 'Authorization: Bearer [hidden]'],
    ['https://example.com/?token=" SECRET"&ok=1', ['SECRET'], 'https://example.com/?token=[hidden]&ok=1'],
    ['https://example.com/?token=" MY_UNCLOSED_SEC&ok=1', ['MY_UNCLOSED_SEC'], 'https://example.com/?token=[hidden]&ok=1'],
    ['https://example.com/?token=" MY_UNCLOSED_SEC', ['MY_UNCLOSED_SEC'], 'https://example.com/?token=[hidden]'],
    ['https://example.com/?authorization=Bearer " MY_UNCLOSED_SEC&ok=1', ['MY_UNCLOSED_SEC'], 'https://example.com/?authorization=[hidden]&ok=1'],
    ['https://example.com/?authorization=Digest username="alice", response=" MY_UNCLOSED_SEC&ok=1', ['alice', 'MY_UNCLOSED_SEC'], 'https://example.com/?authorization=[hidden]&ok=1'],
    ['https://example.com/?token=\\\\\\\\"SUPER_SECRET_123\\\\\\\\"&ok=1', ['SUPER_SECRET_123'], 'https://example.com/?token=[hidden]&ok=1'],
    ['https://example.com/?authorization=Bearer id=\\\\\\\\"SUPER_SECRET_123\\\\\\\\"&ok=1', ['SUPER_SECRET_123'], 'https://example.com/?authorization=[hidden]&ok=1'],
    ['next=https%3A%2F%2Fexample.com%3Ftoken%3D%22 SECRET%22%26ok%3D1', ['SECRET'], 'next=https%3A%2F%2Fexample.com%3Ftoken%3D[hidden]%26ok%3D1'],
    ['next=https%3A%2F%2Fexample.com%3Ftoken%3D%22%20SECRET%22%26ok%3D1', ['SECRET'], 'next=https%3A%2F%2Fexample.com%3Ftoken%3D[hidden]%26ok%3D1'],
    ['next=https%3A%2F%2Fexample.com%3Ftoken%3D%22 MY_UNCLOSED_SEC%26ok%3D1', ['MY_UNCLOSED_SEC'], 'next=https%3A%2F%2Fexample.com%3Ftoken%3D[hidden]%26ok%3D1'],
    ['next=https%3A%2F%2Fexample.com%3Ftoken%3D%22%20MY_UNCLOSED_SEC%26ok%3D1', ['MY_UNCLOSED_SEC'], 'next=https%3A%2F%2Fexample.com%3Ftoken%3D[hidden]%26ok%3D1'],
    ['{"url": "https://example.com/?token=", "ok": 1}', [], '{"url": "https://example.com/?token=", "ok": 1}'],
    ['{"url": "https://example.com/?token=\\" SECRET\\"", "ok": 1}', ['SECRET'], '{"url": "https://example.com/?token=[hidden]", "ok": 1}'],
    ['{"url": "https://example.com/?token=\\" MY_UNCLOSED_SEC", "ok": 1}', ['MY_UNCLOSED_SEC'], '{"url": "https://example.com/?token=[hidden]", "ok": 1}'],
    ['{"url": "https://example.com/?token=\\" MY_UNCLOSED_SEC&ok=1"}', ['MY_UNCLOSED_SEC'], '{"url": "https://example.com/?token=[hidden]&ok=1"}'],
    ['GET "https://example.com/?token=" 200 OK', [], 'GET "https://example.com/?token=" 200 OK'],
    ['Failed "https://example.com/?token=" with "error"', [], 'Failed "https://example.com/?token=" with "error"'],
    ['{"url": "https://example.com/?token=" , "ok": 1}', [], '{"url": "https://example.com/?token=" , "ok": 1}'],
    ['Unexpected " in log; https://example.com/?token=" SECRET"&ok=1', ['SECRET'], 'Unexpected " in log; https://example.com/?token=[hidden]&ok=1'],
    ['Unexpected " in log; https://example.com/?token=" MY_UNCLOSED_SEC&ok=1', ['MY_UNCLOSED_SEC'], 'Unexpected " in log; https://example.com/?token=[hidden]&ok=1'],
    // Round-11 P1/P2 hardening: hyphen-glued & non-keyValue params, query/nested multiline & %0A folding, arbitrary-backslash quoted keys/isQuotedJsonKey, empty-quote Cookie, hyphenated meta suffix, and Cookie partial O(N).
    ['password: token="SEC1"x-api_key="SEC2"', ['SEC1', 'SEC2'], 'password: [hidden]'],
    ['Authorization: Bearer token="SEC1"a-secret="SEC2"', ['SEC1', 'SEC2'], 'Authorization: Bearer [hidden]'],
    ['password: token="SEC1"-sig="SEC2"', ['SEC1', 'SEC2'], 'password: [hidden]'],
    ['password: token="SEC1"-status="ok"', ['SEC1'], 'password: [hidden]-status="ok"'],
    ['password: mypass-error="foo"', ['mypass', 'foo'], 'password: [hidden]'],
    ['next=https%3A%2F%2Fexample.com%3Ftoken%3D%22SEC1%0ASEC2%22%26ok%3D1', ['SEC1', 'SEC2'], 'next=https%3A%2F%2Fexample.com%3Ftoken%3D[hidden]%26ok%3D1'],
    ['next=https%3A%2F%2Fexample.com%3Ftoken%3D%22unclosed%0AX-Api-Key:%20SEC', ['unclosed', 'SEC'], 'next=https%3A%2F%2Fexample.com%3Ftoken%3D[hidden]%0AX-Api-Key:[hidden]'],
    ['next=https%3A%2F%2Fexample.com%3Ftoken%3D%22unclosed%0AX-Api-Key: SEC', ['unclosed', 'SEC'], 'next=https%3A%2F%2Fexample.com%3Ftoken%3D[hidden]%0AX-Api-Key: [hidden]'],
    ['https://example.com/?authorization=Bearer\nMY_SECRET_Q&ok=1', ['MY_SECRET_Q'], 'https://example.com/?authorization=[hidden]&ok=1'],
    ['next=https%3A%2F%2Fexample.com%3Fauthorization%3DBearer%0AMY_SECRET_Q%26ok%3D1', ['MY_SECRET_Q'], 'next=https%3A%2F%2Fexample.com%3Fauthorization%3D[hidden]%26ok%3D1'],
    ['https://x.test/?authorization=Bearer+id="k1",\n+sig="SECRET"&ok=1', ['k1', 'SECRET'], 'https://x.test/?authorization=[hidden]&ok=1'],
    ['https://x.test/?authorization=Bearer%20id="k1",\n%20sig="SECRET"&ok=1', ['k1', 'SECRET'], 'https://x.test/?authorization=[hidden]&ok=1'],
    ['password: token=\n"MY_SECRET_NL"', ['MY_SECRET_NL'], 'password: [hidden]'],
    ['password: token=\n"detail": "connection refused"', [], 'password: [hidden]\n"detail": "connection refused"'],
    ['password: \\\\\\\\"api_key\\\\\\\\": \\\\\\\\"MY_SECRET\\\\\\\\"', ['MY_SECRET'], 'password: \\\\\\\\"api_key\\\\\\\\": \\\\\\\\"[hidden]\\\\\\\\"'],
    ['Authorization: Bearer \\\\\\\\"id\\\\\\\\"=\\\\\\\\"k1\\\\\\\\", \\\\\\\\"sig\\\\\\\\"=\\\\\\\\"MY_SECRET\\\\\\\\"', ['k1', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['\\\\\\\\"token\\\\\\\\": \\\\\\\\"MY_SECRET_4\\\\\\\\"', ['MY_SECRET_4'], '\\\\\\\\"token\\\\\\\\": \\\\\\\\"[hidden]\\\\\\\\"'],
    ['\\\\\\\\\\\\"token\\\\\\\\\\\\": \\\\\\\\\\\\"MY_SECRET_6\\\\\\\\\\\\"', ['MY_SECRET_6'], '\\\\\\\\\\\\"token\\\\\\\\\\\\": \\\\\\\\\\\\"[hidden]\\\\\\\\\\\\"'],
    ['{"Cookie": ""a"=SECRET_A; "b"=SECRET_B"}', ['SECRET_A', 'SECRET_B'], '{"Cookie": "[hidden]"}'],
    // Round-12 P1/P2 hardening: Cookie fail-range cache isolation, two-branch KEY_VALUE_CANDIDATE_RE + openQuote rewind, blank-line prose closed/unclosed quotes, encoded query `+` header & `%20Bearer%20`, top-level glued quoted assignments, unquoted values on quoted sensitive keys, mixed raw/`%3D` query credentials, and backslash-prefixed Cookie stray quotes.
    ['Set-Cookie: a=1; Expires="Wed; Set-Cookie: b=2; Expires=Thu; sid=MY_SECRET"; Path=/', ['MY_SECRET'], 'Set-Cookie: [hidden]; Expires="Wed; Set-Cookie: [hidden]"; Path=/'],
    ['Set-Cookie: a=1; HttpOnly; Path="x; Set-Cookie: b=2; HttpOnly; sid=MY_SECRET"; Secure', ['MY_SECRET'], 'Set-Cookie: [hidden]; HttpOnly; Path="x; Set-Cookie: [hidden]"; Secure'],
    ['Set-Cookie: a=1; Expires="Wed; Set-Cookie: b=2; Expires=Thu; sid=MY_SECRET"', ['MY_SECRET'], 'Set-Cookie: [hidden]; Expires="Wed; Set-Cookie: [hidden]"'],
    ['Set-Cookie: a=1; Expires=Wed; Path="a; Set-Cookie: b=2; Expires=Thu; sid=MY_SECRET"', ['MY_SECRET'], 'Set-Cookie: [hidden]; Expires=Wed; Path="a; Set-Cookie: [hidden]"'],
    ['{"msg": "Set-Cookie: a=1; Path=\\"x; Set-Cookie: b=2; HttpOnly; sid=MY_SECRET\\"; Secure"}', ['MY_SECRET'], '{"msg": "Set-Cookie: [hidden]; Secure"}'],
    ['foo\\\\"token":"MY_SECRET_123"', ['MY_SECRET_123'], 'foo\\\\"token":"[hidden]"'],
    ['foo\\\\\\"token\\":\\"MY_SECRET_123\\"', ['MY_SECRET_123'], 'foo\\\\\\"token\\":\\"[hidden]\\"'],
    ['{"error":"auth failed: \\"token\\":\\"TOPSECRET123\\"","ok":true}', ['TOPSECRET123'], '{"error":"auth failed: \\"token\\":\\"[hidden]\\"","ok":true}'],
    ['{"error":"auth failed: \\"token\\"=\\"TOPSECRET123\\""}', ['TOPSECRET123'], '{"error":"auth failed: \\"token\\"=\\"[hidden]\\""}'],
    ['{"error":"auth failed: \\\\\\"token\\\\\\":\\\\\\"TOPSECRET123\\\\\\""}', ['TOPSECRET123'], '{"error":"auth failed: \\\\\\"token\\\\\\":\\\\\\"[hidden]\\\\\\""}'],
    ['{"error":"auth failed: \\\\\\\\\\\\\\"token\\\\\\\\\\\\\\":\\\\\\\\\\\\\\"TOPSECRET123\\\\\\\\\\\\\\""}', ['TOPSECRET123'], '{"error":"auth failed: \\\\\\\\\\\\\\"token\\\\\\\\\\\\\\":\\\\\\\\\\\\\\"[hidden]\\\\\\\\\\\\\\""}'],
    ['{"error":"\\"token\\":\\"TOPSECRET123\\""}', ['TOPSECRET123'], '{"error":"\\"token\\":\\"[hidden]\\""}'],
    ['{"error":"auth failed: \\"token\\"=TOPSECRET123"}', ['TOPSECRET123'], '{"error":"auth failed: \\"token\\"=[hidden]"}'],
    ['foo\\"token":"MY_SECRET"', [], 'foo\\"token":"MY_SECRET"'],
    ['foo\\\\\\"token":"MY_SECRET"', [], 'foo\\\\\\"token":"MY_SECRET"'],
    [`${'\\\\'.repeat(500)}"token":"MY_SECRET"`, ['MY_SECRET'], `${'\\\\'.repeat(500)}"token":"[hidden]"`],
    ['token="\nthis is MY_SECRET_PART2"', ['MY_SECRET_PART2'], 'token="[hidden]"'],
    ['token="\nThis is MY_SECRET_PART2"', ['MY_SECRET_PART2'], 'token="[hidden]"'],
    ['token="   \nthis is MY_SECRET_PART2"', ['MY_SECRET_PART2'], 'token="[hidden]"'],
    ['password: token="\nthis is MY_SECRET_PART2"', ['MY_SECRET_PART2'], 'password: [hidden]'],
    ['{"msg":"token=\\"\nthis is MY_SECRET_PART2\\""}', ['MY_SECRET_PART2'], '{"msg":"token=\\"[hidden]\\""}'],
    ['token="\nthis is normal log text', [], 'token="\nthis is normal log text'],
    ['token="\nthis is normal log\nfoo="bar"', [], 'token="\nthis is normal log\nfoo="bar"'],
    ['token="\nThis is normal error text', [], 'token="\nThis is normal error text'],
    ['token="\nthis is normal log\napi_key="MY_SECRET"', ['MY_SECRET'], 'token="\nthis is normal log\napi_key="[hidden]"'],
    ['password: token="\nthis is normal log text', [], 'password: [hidden]"\nthis is normal log text'],
    ['https://x/%3Ftoken%3DTOPSECRET123+Authorization:%20Bearer%20REAL2', ['TOPSECRET123', 'REAL2'], 'https://x/%3Ftoken%3D[hidden]+Authorization:%20Bearer%20[hidden]'],
    ['https://x/%3Ftoken%3DTOPSECRET123+Authorization%3A%20Bearer%20REAL2', ['TOPSECRET123', 'REAL2'], 'https://x/%3Ftoken%3D[hidden]+Authorization%3A%20Bearer%20[hidden]'],
    ['https://x/%3Ftoken%3DTOPSECRET123+X-Api-Key:%20MY_SECRET', ['TOPSECRET123', 'MY_SECRET'], 'https://x/%3Ftoken%3D[hidden]+X-Api-Key:[hidden]'],
    ['https://x/%3Ftoken%3DTOPSECRET123+Authorization:%20Basic%20dXNlcjpwYXNz', ['TOPSECRET123', 'dXNlcjpwYXNz'], 'https://x/%3Ftoken%3D[hidden]+Authorization:%20Basic%20[hidden]'],
    ['https://x/%3Ftoken%3DTOPSECRET123+Cookie:%20sid=MY_SECRET', ['TOPSECRET123', 'MY_SECRET'], 'https://x/%3Ftoken%3D[hidden]+Cookie:[hidden]'],
    ['https://x/?token=TOPSECRET123%20Authorization:%20Bearer%20REAL2', ['TOPSECRET123', 'REAL2'], 'https://x/?token=[hidden]%20Authorization:%20Bearer%20[hidden]'],
    ['token="a"_password="TOPSECRET123"', ['TOPSECRET123'], 'token="[hidden]"_password="[hidden]"'],
    ['token="a"_api_key="SEC2"', ['SEC2'], 'token="[hidden]"_api_key="[hidden]"'],
    ['token="a"-api_key="SEC2"', ['SEC2'], 'token="[hidden]"-api_key="[hidden]"'],
    ['token="a"_"password"="TOPSECRET123"', ['TOPSECRET123'], 'token="[hidden]"_"password"="[hidden]"'],
    ['token="a"_status=500', [], 'token="[hidden]"_status=500'],
    ['token="a"_non-secret="ok"', [], 'token="[hidden]"_non-secret="ok"'],
    ['{"msg":"token=\\"a\\"_password=\\"TOPSECRET123\\""}', ['TOPSECRET123'], '{"msg":"token=\\"[hidden]\\"_password=\\"[hidden]\\""}'],
    ["token='a'_password='TOPSECRET123'", ['TOPSECRET123'], "token='[hidden]'_password='[hidden]'"],
    ['password: "api_key"=MY_SECRET', ['MY_SECRET'], 'password: "api_key"=[hidden]'],
    ['password: "secret": MY_SECRET', ['MY_SECRET'], 'password: "secret": [hidden]'],
    ['token="SEC1\nline2 "password"=MY_SECRET', ['SEC1', 'MY_SECRET'], 'token=[hidden] "password"=[hidden]'],
    ['token="SEC1\nline2 "api_key": MY_SECRET', ['SEC1', 'MY_SECRET'], 'token=[hidden] "api_key": [hidden]'],
    ['Authorization: Bearer "api_key"=MY_SECRET', ['MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer "api_key": MY_SECRET', ['MY_SECRET'], 'Authorization: [hidden] "api_key": [hidden]'],
    ['password: \\\\\\\\"api_key\\\\\\\\": MY_SECRET', ['MY_SECRET'], 'password: \\\\\\\\"api_key\\\\\\\\": [hidden]'],
    ['{"msg": "password: \\"api_key\\"=MY_SECRET"}', ['MY_SECRET'], '{"msg": "password: \\"api_key\\"=[hidden]"}'],
    ['https://x/?token%3DTOPSECRET123', ['TOPSECRET123'], 'https://x/?token%3D[hidden]'],
    ['https://x/?authorization%3DBearer%20TOPSECRET123', ['TOPSECRET123'], 'https://x/?authorization%3D[hidden]'],
    ['https://x/?token%3D%22TOPSECRET123%0APART2%22&ok=1', ['TOPSECRET123', 'PART2'], 'https://x/?token%3D[hidden]&ok=1'],
    ['https://x/?ok=1&token%3DTOPSECRET123&next=2', ['TOPSECRET123'], 'https://x/?ok=1&token%3D[hidden]&next=2'],
    ['https://x/?ok=1&amp;token%3DTOPSECRET123&amp;next=2', ['TOPSECRET123'], 'https://x/?ok=1&amp;token%3D[hidden]&amp;next=2'],
    ['https://x/?ok=1&amp%3Btoken%3DTOPSECRET123&next=2', ['TOPSECRET123'], 'https://x/?ok=1&amp%3Btoken%3D[hidden]&next=2'],
    ['https://x/#token%3DTOPSECRET123', ['TOPSECRET123'], 'https://x/#token%3D[hidden]'],
    ['https://x/?token=RAW_SECRET&api_key%3DENC_SECRET&next=2', ['RAW_SECRET', 'ENC_SECRET'], 'https://x/?token=[hidden]&api_key%3D[hidden]&next=2'],
    ['Cookie: a=\\x"TOPSECRET123"; b=SECRET2', ['TOPSECRET123', 'SECRET2'], 'Cookie: [hidden]'],
    ['Cookie: a=\\x"TOPSECRET123" ; b=SECRET2', ['TOPSECRET123', 'SECRET2'], 'Cookie: [hidden]'],
    ['Cookie: a=1", status=500', [], 'Cookie: [hidden]", status=500'],
    ['{"Cookie": "a=1; b=2"}', ['a=1', 'b=2'], '{"Cookie": "[hidden]"}'],
    ['{"msg": "Cookie: a=\\\\x\\"TOPSECRET123\\"; b=SECRET2"}', ['TOPSECRET123', 'SECRET2'], '{"msg": "Cookie: [hidden]"}'],
    ['Cookie: a=\\x"TOP1"y"TOP2"; b=SECRET2', ['TOP1', 'TOP2', 'SECRET2'], 'Cookie: [hidden]'],
    ['Cookie: a="x"', ['x'], 'Cookie: [hidden]'],
    ['{"msg": "Cookie: a=1\\"; \\"next\\": \\"ok\\""}', [], '{"msg": "Cookie: [hidden]\\"; \\"next\\": \\"ok\\""}'],
  ]

  for (const [input, forbidden, expected] of cases) {
    const out = cleanText(input, { home: '' })
    for (const secret of forbidden) {
      assert.equal(out.includes(secret), false, `cleanText nested case leaked ${secret}: ${out}`)
    }
    assert.equal(out, expected)
    assert.equal(cleanText(out, { home: '' }), expected)
  }

  for (const tripleJson of [
    JSON.stringify(JSON.stringify({ msg: 'token=\\"MY_SECRET\\"' })),
    JSON.stringify(JSON.stringify({ msg: '\\"token\\":\\"MY_SECRET\\"' })),
  ]) {
    const cleaned = cleanText(tripleJson, { home: '' })
    const parsed = JSON.parse(JSON.parse(cleaned))
    assert.equal(typeof parsed.msg, 'string')
    assert.equal(parsed.msg.includes('MY_SECRET'), false)
    assert.equal(parsed.msg.includes('[hidden]'), true)
  }

  const quadJson = JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify({ msg: 'password: token="MY SECRET" status=500' }))))
  assert.deepEqual(JSON.parse(JSON.parse(JSON.parse(JSON.parse(cleanText(quadJson, { home: '' }))))), { msg: 'password: [hidden] status=500' })
  const quintJson = JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify({ token: 'MY_SECRET' })))))
  assert.deepEqual(JSON.parse(JSON.parse(JSON.parse(JSON.parse(JSON.parse(cleanText(quintJson, { home: '' })))))), { token: '[hidden]' })

  const stackWithPaths = cleanText('SyntaxError: bad token="abc\n    at parseConfig (/app/config.js:10:5)\n    at main (/app/index.js:20:3)', { home: '', redactPaths: false })
  assert.equal(stackWithPaths, 'SyntaxError: bad token=[hidden]\n    at parseConfig (/app/config.js:10:5)\n    at main (/app/index.js:20:3)')
  assert.equal(cleanText(stackWithPaths, { home: '', redactPaths: false }), stackWithPaths)

  // Linear-time O(N) performance and ReDoS verification for quote tracker, JSON literal/prose/structural gaps, and Bearer metadata scanning.
  const started = performance.now()
  assert.equal(cleanText(`password: token=",${'1'.repeat(60)}!"`, { home: '' }), 'password: [hidden]')
  assert.equal(cleanText(`Bearer a=",${'1'.repeat(60)}!"`, { home: '' }), 'Bearer [hidden]')
  cleanText(`"Bearer a=" ${','.repeat(40)}X" "y"`, { home: '' })
  cleanText(`"Bearer a=" ${' '.repeat(50_000)}X" "y"`, { home: '' })
  cleanText(`"Bearer a=" ${'a '.repeat(25_000)}X" "y"`, { home: '' })
  cleanText(`password: a="${','.repeat(20_000)}X"`, { home: '' })
  cleanText(`Bearer id="1", ${"detail=\"Bearer id='2', ".repeat(2_000)}`, { home: '' })
  cleanText(`Bearer a="1", ${'detail="Bearer id=\\"2\\", '.repeat(2_000)}`, { home: '' })
  cleanText(`{"a":"${'password: a=\\"1 '.repeat(2_000)}"}`, { home: '' })
  cleanText(`Failed "Basic Ym9iOnNlY3JldDE=" ${'a '.repeat(40)}! "x"`, { home: '' })
  cleanText(`Bearer id="k1", ${'detail="Bearer x", '.repeat(2_000)}`, { home: '' })
  cleanText(`Bearer detail="Bearer detail=" `.repeat(2_000), { home: '' })
  cleanText(`password: token="a"${'_api_key="b"'.repeat(5_000)}`, { home: '' })
  cleanText(`Authorization: ${'Bearer '.repeat(5_000)}SECRET`, { home: '' })
  cleanText(`${'a'.repeat(40_000)}${'Authorization: Bearer [hidden], api_key="x" '.repeat(2_000)}`, { home: '' })
  cleanText(`failed with ${'Bearer '.repeat(5_000)}SECRET`, { home: '' })
  cleanText(`Bearer id=k1, ${'detail="x", '.repeat(2_000)}`, { home: '' })
  cleanText(`Bearer id="k1", ${'code=401, '.repeat(5_000)}`, { home: '' })
  cleanText(`Set-Cookie: sid=SECRET1${'; Expires=Wed, 21 Oct 2015 07:28:00 GMT'.repeat(500)}; sid2=SECRET2`, { home: '' })
  assert.equal(cleanText(`Set-Cookie: a=1; ${'HttpOnly; '.repeat(2_000)}b=REAL_SECRET`, { home: '' }), 'Set-Cookie: [hidden]')
  cleanText(`Set-Cookie: a=1; ${'HttpOnly; '.repeat(2_000)}`, { home: '' })
  cleanText(`${'\\'.repeat(50_000)}"`, { home: '' })
  cleanText(`${'\\'.repeat(50_000)}"token":"x"`, { home: '' })
  cleanText(`token=${'\\'.repeat(50_000)}a`, { home: '' })
  cleanText(`Bearer ${'a '.repeat(2_000)}= x`, { home: '' })
  cleanText(`"Basic Ym9iOnNlY3JldDE=", `.repeat(5_000), { home: '' })
  cleanText(`password: a="b" `.repeat(5_000), { home: '' })
  // O(1)-stack iterative glued Cookie / non-Cookie chains (must never throw RangeError)
  assert.equal(cleanText(`Cookie: ${'a=" "_k='.repeat(2_000)}secret`, { home: '' }), 'Cookie: [hidden]')
  assert.equal(cleanText(`Cookie: ${'a=" "x"k"='.repeat(3_000)}secret`, { home: '' }), 'Cookie: [hidden]')
  assert.equal(cleanText(`password: ${'a=" "_k='.repeat(3_000)}secret`, { home: '' }), 'password: [hidden]')
  // Linear O(N) scaling for repeated pre-redacted token=[hidden]; and multiline Cookie/Auth forms
  const tSemi1Start = performance.now()
  cleanText(`${'token=[hidden];'.repeat(1_000)}token=SEC`, { home: '' })
  const tSemi1 = performance.now() - tSemi1Start
  const tSemi2Start = performance.now()
  const semiOut = cleanText(`${'token=[hidden];'.repeat(2_000)}token=SEC`, { home: '' })
  const tSemi2 = performance.now() - tSemi2Start
  assert.equal(semiOut.includes('SEC'), false)
  assert.ok(tSemi2 < Math.max(80, tSemi1 * 5), `token=[hidden]; scaling must stay linear (n=1000: ${tSemi1.toFixed(1)}ms, n=2000: ${tSemi2.toFixed(1)}ms)`)
  cleanText('token=[hidden]:'.repeat(2_000), { home: '' })
  cleanText('Authorization: Bearer [hidden], '.repeat(2_000), { home: '' })
  cleanText('token="token":'.repeat(2_000), { home: '' })
  cleanText(`Cookie: ${'Expires=Wed, 21 Oct 2015; '.repeat(2_000)}`, { home: '' })
  cleanText(`Cookie: a="x\n${'b="y\n'.repeat(2_000)}`, { home: '' })
  cleanText(`Cookie: a="x\nstatus=500\n`.repeat(2_000), { home: '' })
  cleanText(`Authorization: Bearer\n${'  detail="x"\n'.repeat(2_000)}`, { home: '' })
  cleanText(`Set-Cookie: a=1; Path=/\n`.repeat(2_000), { home: '' })
  cleanText('token=[hidden], token="a" '.repeat(2_000), { home: '' })
  // Linear O(N) scaling for semicolon-free Cookie Expires / quoted-attr / glued assignments
  const tCookieExp1Start = performance.now()
  cleanText('Cookie=Expires=a '.repeat(2_000), { home: '' })
  const tCookieExp1 = performance.now() - tCookieExp1Start
  const tCookieExp2Start = performance.now()
  cleanText('Cookie=Expires=a '.repeat(4_000), { home: '' })
  const tCookieExp2 = performance.now() - tCookieExp2Start
  assert.ok(tCookieExp2 < Math.max(80, tCookieExp1 * 5), `Cookie=Expires=a scaling must stay linear (n=2000: ${tCookieExp1.toFixed(1)}ms, n=4000: ${tCookieExp2.toFixed(1)}ms)`)
  cleanText('x|Cookie: Expires=Wed\nfoo\n'.repeat(4_000), { home: '' })
  cleanText('Cookie=Path=";" '.repeat(4_000), { home: '' })
  cleanText('x|Cookie=Secure; Expires=a\nfoo\n'.repeat(4_000), { home: '' })
  cleanText('Cookie=Expires=a Cookie=Path=/ '.repeat(4_000), { home: '' })
  cleanText('password: 123456_api_key = "SEC3" '.repeat(2_000), { home: '' })
  cleanText(`Cookie: a=1; ${'Expires="/a;b" '.repeat(2_000)}}`, { home: '' })
  cleanText('token=\\\\\\\\"a '.repeat(2_000), { home: '' })
  cleanText('token=\\\\\\\\\\"a '.repeat(2_000), { home: '' })
  cleanText('token=\\\\\\\\\\\\"a '.repeat(2_000), { home: '' })
  assert.equal(cleanText(`token=${'\\'.repeat(50_000)}"SUPER_SECRET`, { home: '' }).includes('SUPER_SECRET'), false)
  cleanText('https://x/?token=" a&'.repeat(2_000), { home: '' })
  cleanText('next=https%3A%2F%2Fx%3Ftoken%3D%22 a%26'.repeat(2_000), { home: '' })
  cleanText('password: " a '.repeat(2_000), { home: '' })
  cleanText('{"msg": "password: \\" a", "b": 1} '.repeat(2_000), { home: '' })
  const tCookieJsonl1Start = performance.now()
  cleanText('{"msg": "Cookie: a=\\"x\nRetry-After: 5"}\n'.repeat(500), { home: '' })
  const tCookieJsonl1 = performance.now() - tCookieJsonl1Start
  const tCookieJsonl2Start = performance.now()
  cleanText('{"msg": "Cookie: a=\\"x\nRetry-After: 5"}\n'.repeat(1_000), { home: '' })
  const tCookieJsonl2 = performance.now() - tCookieJsonl2Start
  assert.ok(tCookieJsonl2 < Math.max(80, tCookieJsonl1 * 5), `JSONL partial Cookie scaling must stay linear (n=500: ${tCookieJsonl1.toFixed(1)}ms, n=1000: ${tCookieJsonl2.toFixed(1)}ms)`)
  cleanText("err ' Cookie: a='x\nRetry-After: 5\n".repeat(2_000), { home: '' })
  // Round-12 O(N) scaling: quoted Cookie attr + trailing Path=/; chain, backslash runs, escaped JSON keys, blank-line prose, mixed query, glued top-level, stray Cookie quotes.
  const tTrail1Start = performance.now()
  cleanText(`Set-Cookie: a=1; Expires="Wed; Set-Cookie: b=2; sid=SEC"; ${'Path=/; '.repeat(2_000)}Secure`, { home: '', maxLength: 40_000 })
  const tTrail1 = performance.now() - tTrail1Start
  const tTrail2Start = performance.now()
  const trailOut = cleanText(`Set-Cookie: a=1; Expires="Wed; Set-Cookie: b=2; sid=SEC"; ${'Path=/; '.repeat(4_000)}Secure`, { home: '', maxLength: 80_000 })
  const tTrail2 = performance.now() - tTrail2Start
  assert.equal(trailOut.includes('SEC'), false)
  assert.ok(tTrail2 < Math.max(80, tTrail1 * 5), `Set-Cookie trailing Path=/; scaling must stay linear (n=2000: ${tTrail1.toFixed(1)}ms, n=4000: ${tTrail2.toFixed(1)}ms)`)
  cleanText(`${'\\\\'.repeat(10_000)}x`, { home: '' })
  cleanText('Cookie: a=1" ; '.repeat(4_000), { home: '' })
  cleanText('{"error":"auth failed: \\"token\\":\\"SEC\\""} '.repeat(2_000), { home: '' })
  cleanText('foo token="\nthis is normal log '.repeat(2_000), { home: '' })
  cleanText('https://x/?ok=1&token%3DSEC&'.repeat(2_000), { home: '' })
  cleanText(`token="a"${'_password="SEC"'.repeat(2_000)}`, { home: '' })
  const elapsed = performance.now() - started
  assert.ok(elapsed < 2500, `nested quoted assignment cleanText must finish in linear time (<2500ms), took ${elapsed.toFixed(1)}ms`)
})

test('cleanText and sanitizeSocketDiagnosticText maintain parity on Round-12 hardening cases', () => {
  const parityInputs = [
    ['Set-Cookie: a=1; Expires="Wed; Set-Cookie: b=2; Expires=Thu; sid=MY_SECRET"; Path=/', ['MY_SECRET'], true],
    ['Set-Cookie: a=1; HttpOnly; Path="x; Set-Cookie: b=2; HttpOnly; sid=MY_SECRET"; Secure', ['MY_SECRET'], true],
    ['foo\\\\"token":"MY_SECRET_123"', ['MY_SECRET_123'], true],
    ['foo\\\\\\"token\\":\\"MY_SECRET_123\\"', ['MY_SECRET_123'], true],
    ['{"error":"auth failed: \\"token\\":\\"TOPSECRET123\\"","ok":true}', ['TOPSECRET123'], true],
    ['{"error":"auth failed: \\"token\\"=\\"TOPSECRET123\\""}', ['TOPSECRET123'], true],
    ['{"error":"auth failed: \\\\\\"token\\\\\\":\\\\\\"TOPSECRET123\\\\\\""}', ['TOPSECRET123'], true],
    ['{"error":"auth failed: \\\\\\\\\\\\\\"token\\\\\\\\\\\\\\":\\\\\\\\\\\\\\"TOPSECRET123\\\\\\\\\\\\\\""}', ['TOPSECRET123'], true],
    ['token="\nthis is MY_SECRET_PART2"', ['MY_SECRET_PART2'], true],
    ['token="\nthis is normal log text', [], false],
    ['token="\nthis is normal log\nfoo="bar"', [], false],
    ['https://x/%3Ftoken%3DTOPSECRET123+Authorization:%20Bearer%20REAL2', ['TOPSECRET123', 'REAL2'], true],
    ['https://x/%3Ftoken%3DTOPSECRET123+Authorization%3A%20Bearer%20REAL2', ['TOPSECRET123', 'REAL2'], true],
    ['https://x/%3Ftoken%3DTOPSECRET123+X-Api-Key:%20MY_SECRET', ['TOPSECRET123', 'MY_SECRET'], true],
    ['token="a"_password="TOPSECRET123"', ['TOPSECRET123'], true],
    ['token="a"_api_key="SEC2"', ['SEC2'], true],
    ['token="a"-api_key="SEC2"', ['SEC2'], true],
    ['password: "api_key"=MY_SECRET', ['MY_SECRET'], true],
    ['password: "secret": MY_SECRET', ['MY_SECRET'], true],
    ['token="SEC1\nline2 "password"=MY_SECRET', ['SEC1', 'MY_SECRET'], true],
    ['token="SEC1\nline2 "api_key": MY_SECRET', ['SEC1', 'MY_SECRET'], true],
    ['Authorization: Bearer "api_key"=MY_SECRET', ['MY_SECRET'], true],
    ['password: \\\\\\\\"api_key\\\\\\\\": MY_SECRET', ['MY_SECRET'], true],
    ['https://x/?token%3DTOPSECRET123', ['TOPSECRET123'], true],
    ['https://x/?authorization%3DBearer%20TOPSECRET123', ['TOPSECRET123'], true],
    ['https://x/?token%3D%22TOPSECRET123%0APART2%22&ok=1', ['TOPSECRET123', 'PART2'], true],
    ['https://x/?ok=1&token%3DTOPSECRET123&next=2', ['TOPSECRET123'], true],
    ['Cookie: a=\\x"TOPSECRET123"; b=SECRET2', ['TOPSECRET123', 'SECRET2'], true],
    ['Cookie: a=\\x"TOPSECRET123" ; b=SECRET2', ['TOPSECRET123', 'SECRET2'], true],
    ['Cookie: a=1", status=500', [], true],
    ['{"Cookie": "a=1; b=2"}', ['a=1', 'b=2'], true],
  ]
  for (const [input, secrets, linkIdempotent] of parityInputs) {
    const ds1 = cleanText(input, { home: '', maxLength: 4096 })
    const ds2 = cleanText(ds1, { home: '', maxLength: 4096 })
    const lk1 = sanitizeSocketDiagnosticText(input, 4096)
    for (const secret of secrets) {
      assert.equal(ds1.includes(secret), false, `ds-bot leaked ${secret}: ${ds1}`)
      assert.equal(lk1.includes(secret), false, `link leaked ${secret}: ${lk1}`)
    }
    assert.equal(ds2, ds1, `ds-bot not idempotent for ${input}`)
    assert.equal(lk1, ds1.replace(/\r?\n/g, ' '), `ds-bot vs link parity mismatch for ${input}`)
    if (linkIdempotent) {
      assert.equal(sanitizeSocketDiagnosticText(lk1, 4096), lk1, `link not idempotent for ${input}`)
    }
  }
})
