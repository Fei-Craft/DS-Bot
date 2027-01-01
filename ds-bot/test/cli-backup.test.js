import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readZipBuffer } from '../src/host/zip.js'
import { serializeSessionLogBuffer } from '../src/host/session-log-repair.js'
import { decryptSecrets, encryptSecrets } from '../src/host/secrets-crypto.js'

const CLI_PATH = fileURLToPath(new URL('../bin/ds-bot-cli.mjs', import.meta.url))

function runCli(args, env = {}) {
  return execFileSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  })
}

function makeCliHome() {
  const dshRoot = mkdtempSync(join(tmpdir(), 'ds-bot-cli-dsh-'))
  const dir = join(dshRoot, 'bot')
  mkdirSync(join(dir, 'memory'), { recursive: true })
  mkdirSync(join(dir, 'ledger'), { recursive: true })
  mkdirSync(join(dshRoot, 'sessions', '_no-cwd', 'part-cli'), { recursive: true })
  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-cli-source',
    bots: {
      'bot-cli': { id: 'bot-cli', name: 'CliBot', role: 'Tester', model: 'deepseek-chat', segments: [{ sessionId: 'part-cli' }] },
    },
    rooms: {
      'room-cli': { id: 'room-cli', name: 'CliGroup', members: ['bot-cli'] },
    },
  }, null, 2))
  writeFileSync(join(dir, 'memory', 'MEMORY.md'), '# CLI Memory\n')
  // Real canonical DSH v4 session log file for Bot CLI export
  const cliHeader = { type: 'session', version: 4, id: 'part-cli', createdAt: 1736931600000 }
  const cliEvents = [
    { seq: 1, type: 'user/message', time: Date.parse('2026-01-15T09:00:00Z'), data: { source: { kind: 'user' }, content: 'Hello from DSH session' } },
    { seq: 2, type: 'assistant/message', time: Date.parse('2026-01-15T09:00:03Z'), data: { message: { content: 'Reply from CliBot' } } },
  ]
  writeFileSync(
    join(dshRoot, 'sessions', '_no-cwd', 'part-cli', 'session.v4.jsonl'),
    serializeSessionLogBuffer(cliHeader, cliEvents, { compressed: false }),
  )
  // Real group ledger book format (user: kind='user', bot: no kind, round event: kind='round' skipped)
  writeFileSync(join(dir, 'ledger', 'group-room-cli.jsonl'), [
    JSON.stringify({ kind: 'user', text: 'Ping group', at: '2026-01-15T10:00:00Z' }),
    JSON.stringify({ kind: 'round', status: 'done', at: '2026-01-15T10:00:01Z' }),
    JSON.stringify({ botId: 'bot-cli', name: 'CliBot', text: 'Pong group', at: '2026-01-15T10:00:02Z' }),
  ].join('\n') + '\n')
  return { dshRoot, home: dir }
}

test('ds-bot CLI backup and restore (--merge and replace) work end-to-end with --json', () => {
  const { dshRoot, home: srcHome } = makeCliHome()
  const destDir = mkdtempSync(join(tmpdir(), 'ds-bot-cli-dest-'))
  const dstDshRoot = mkdtempSync(join(tmpdir(), 'ds-bot-cli-restore-dsh-'))
  const dstHome = join(dstDshRoot, 'bot')
  mkdirSync(dstHome, { recursive: true })
  try {
    // 1. Backup to local directory
    const backupOut = runCli(['backup', '--home', srcHome, '--target', 'local', '--dir', destDir, '--json'])
    const backupJson = JSON.parse(backupOut)
    assert.equal(backupJson.ok, true)
    assert.ok(existsSync(backupJson.location))

    // 2. Seed existing bot in dstHome and verify default restore mode is merge (safe default)
    writeFileSync(join(dstHome, 'state.json'), JSON.stringify({
      version: 1,
      workspaceId: 'ws-dst-existing',
      bots: { 'bot-existing': { id: 'bot-existing', name: 'ExistingBot' } },
      rooms: {},
    }, null, 2))

    const mergeOut = runCli(['restore', backupJson.location, '--home', dstHome, '--json'])
    const mergeJson = JSON.parse(mergeOut)
    assert.equal(mergeJson.ok, true)
    assert.equal(mergeJson.report.mode, 'merge')
    assert.deepEqual(mergeJson.report.addedBots, ['bot-cli'])

    const mergedState = JSON.parse(readFileSync(join(dstHome, 'state.json'), 'utf8'))
    assert.deepEqual(Object.keys(mergedState.bots).sort(), ['bot-cli', 'bot-existing'])

    // 3. Explicit --mode replace restore
    const replaceOut = runCli(['restore', backupJson.location, '--home', dstHome, '--mode', 'replace', '--json'])
    const replaceJson = JSON.parse(replaceOut)
    assert.equal(replaceJson.ok, true)
    assert.equal(replaceJson.report.mode, 'replace')
    const replacedState = JSON.parse(readFileSync(join(dstHome, 'state.json'), 'utf8'))
    assert.deepEqual(Object.keys(replacedState.bots), ['bot-cli'])
  } finally {
    rmSync(dshRoot, { recursive: true, force: true })
    rmSync(destDir, { recursive: true, force: true })
    rmSync(dstDshRoot, { recursive: true, force: true })
  }
})

test('ds-bot CLI export reads real DSH session logs and group ledgers for md, json, and docx formats', () => {
  const { dshRoot, home } = makeCliHome()
  const outDir = mkdtempSync(join(tmpdir(), 'ds-bot-cli-export-'))
  try {
    // 1. Bot export from real DSH session log
    const botMdPath = join(outDir, 'bot.md')
    const botRes = JSON.parse(runCli(['export', '--home', home, '--bot', 'bot-cli', '--format', 'md', '--out', botMdPath, '--json']))
    assert.equal(botRes.ok, true)
    const botMd = readFileSync(botMdPath, 'utf8')
    assert.match(botMd, /Hello from DSH session/)
    assert.match(botMd, /Reply from CliBot/)

    // 2. Group export from real ledger book (skipping round events)
    const mdPath = join(outDir, 'group.md')
    const mdRes = JSON.parse(runCli(['export', '--home', home, '--group', 'room-cli', '--format', 'md', '--out', mdPath, '--json']))
    assert.equal(mdRes.ok, true)
    assert.match(readFileSync(mdPath, 'utf8'), /Ping group/)

    const jsonPath = join(outDir, 'group.json')
    const jsonRes = JSON.parse(runCli(['export', '--home', home, '--group', 'room-cli', '--format', 'json', '--out', jsonPath, '--json']))
    assert.equal(jsonRes.ok, true)
    const parsed = JSON.parse(readFileSync(jsonPath, 'utf8'))
    assert.equal(parsed.messages.length, 2)
    assert.equal(parsed.messages[0].speaker, 'User')
    assert.equal(parsed.messages[1].speaker, 'CliBot')

    const docxPath = join(outDir, 'group.docx')
    const docxRes = JSON.parse(runCli(['export', '--home', home, '--group', 'room-cli', '--format', 'docx', '--out', docxPath, '--json']))
    assert.equal(docxRes.ok, true)
    const zipEntries = readZipBuffer(readFileSync(docxPath))
    assert.ok(zipEntries.has('word/document.xml'))

    // 3. Bot without readable DSH session logs must fail loudly on single --bot export.
    const state = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
    state.bots['bot-cli-2'] = { id: 'bot-cli-2', name: 'CliBot', role: 'Tester 2', model: 'deepseek-chat', parts: ['missing-part'] }
    state.rooms['room-cli-2'] = { id: 'room-cli-2', name: 'CliGroup', members: ['bot-cli'] }
    writeFileSync(join(home, 'state.json'), JSON.stringify(state, null, 2))
    assert.throws(
      () => runCli(['export', '--home', home, '--bot', 'bot-cli-2', '--format', 'md', '--out', join(outDir, 'missing.md')]),
      /session/i,
    )

    // 4. Duplicate display names must be deduplicated in bulk --all ZIP export, and missing-log bots recorded in _export-errors.json.
    const allPath = join(outDir, 'all.zip')
    const allRes = JSON.parse(runCli(['export', '--home', home, '--all', '--format', 'md', '--out', allPath, '--json']))
    assert.equal(allRes.ok, true)
    assert.equal(allRes.conversationCount, 3)
    assert.equal(allRes.errors?.length, 1)
    assert.equal(allRes.errors[0].id, 'bot-cli-2')
    const allEntries = readZipBuffer(readFileSync(allPath))
    assert.equal(allEntries.size, 4, '3 exported conversations + _export-errors.json')
    assert.ok(allEntries.has('_export-errors.json'))
    const errReport = JSON.parse(allEntries.get('_export-errors.json').toString('utf8'))
    assert.ok(errReport && typeof errReport === 'object' && !Array.isArray(errReport), '_export-errors.json must be an object matching host schema')
    assert.equal(Array.isArray(errReport.errors), true)
    assert.equal(errReport.errors.length, 1)
    assert.equal(errReport.errors[0].id, 'bot-cli-2')
  } finally {
    rmSync(dshRoot, { recursive: true, force: true })
    rmSync(outDir, { recursive: true, force: true })
  }
})

test('ds-bot CLI export reads real nested zstd-compressed v4 DSH session logs', () => {
  const dshRoot = mkdtempSync(join(tmpdir(), 'ds-bot-cli-zstd-dsh-'))
  const home = join(dshRoot, 'bot')
  const outDir = mkdtempSync(join(tmpdir(), 'ds-bot-cli-zstd-out-'))
  try {
    const cwdKey = 'workspace-abc123'
    const sessionId = 'sess-zstd-1'
    mkdirSync(home, { recursive: true })
    mkdirSync(join(dshRoot, 'sessions', cwdKey, sessionId), { recursive: true })
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      bots: {
        'bot-zstd': { id: 'bot-zstd', name: 'ZstdBot', segments: [{ sessionId }] },
      },
      rooms: {},
    }, null, 2))

    const header = {
      type: 'session',
      version: 4,
      id: sessionId,
      createdAt: 1736931600000,
      isSeeded: false,
      delegationDepth: 0,
    }
    const events = [
      {
        seq: 1,
        type: 'user/message',
        time: 1736931601000,
        surfaceOp: 'append',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Hello from zstd v4' }] },
      },
      {
        seq: 2,
        type: 'assistant/message',
        time: 1736931605000,
        surfaceOp: 'append',
        data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Compressed reply from ZstdBot' }] } },
      },
    ]
    const compressed = serializeSessionLogBuffer(header, events, { compressed: true })
    writeFileSync(join(dshRoot, 'sessions', cwdKey, sessionId, 'session.v4.jsonl.zstd'), compressed)

    const outPath = join(outDir, 'zstd-bot.json')
    const res = JSON.parse(runCli(['export', '--home', home, '--bot', 'bot-zstd', '--format', 'json', '--out', outPath, '--json']))
    assert.equal(res.ok, true)
    const parsed = JSON.parse(readFileSync(outPath, 'utf8'))
    assert.equal(parsed.messages.length, 2)
    assert.equal(parsed.messages[0].role, 'user')
    assert.equal(parsed.messages[0].timestamp, new Date(1736931601000).toISOString())
    assert.equal(parsed.messages[0].text, 'Hello from zstd v4')
    assert.equal(parsed.messages[1].role, 'assistant')
    assert.equal(parsed.messages[1].speaker, 'ZstdBot')
    assert.equal(parsed.messages[1].timestamp, new Date(1736931605000).toISOString())
    assert.equal(parsed.messages[1].text, 'Compressed reply from ZstdBot')
  } finally {
    rmSync(dshRoot, { recursive: true, force: true })
    rmSync(outDir, { recursive: true, force: true })
  }
})

test('ds-bot CLI boolean flags before positional args and DS_BOT_SHELL_DATA discovery', () => {
  const { dshRoot } = makeCliHome()
  const shellData = mkdtempSync(join(tmpdir(), 'ds-bot-cli-shell-'))
  const outDir = mkdtempSync(join(tmpdir(), 'ds-bot-cli-flags-'))
  try {
    // Configure locations.json inside DS_BOT_SHELL_DATA pointing to dshRoot.
    writeFileSync(join(shellData, 'locations.json'), JSON.stringify({ dataDir: dshRoot }))

    // Run backup without --home using DS_BOT_SHELL_DATA discovery, with --json before other flags.
    const archiveOut = join(outDir, 'discovered.zip')
    const backed = JSON.parse(runCli(['backup', '--json', '--out', archiveOut], {
      DS_BOT_SHELL_DATA: shellData,
      DS_BOT_HOME: '',
      DSH_HOME: '',
    }))
    assert.equal(backed.ok, true)
    assert.equal(backed.botCount, 1)

    // Restore with boolean --merge immediately before positional archive path (must not swallow archive path).
    const restoreDshRoot = mkdtempSync(join(tmpdir(), 'ds-bot-cli-merge-pos-dsh-'))
    const restoreTarget = join(restoreDshRoot, 'bot')
    try {
      const restored = JSON.parse(runCli(['restore', '--json', '--merge', archiveOut, '--home', restoreTarget]))
      assert.equal(restored.ok, true)
      assert.equal(restored.report.mode, 'merge')
      assert.deepEqual(restored.report.addedBots, ['bot-cli'])
    } finally {
      rmSync(restoreDshRoot, { recursive: true, force: true })
    }

    // Export with boolean --json immediately before positional bot name (must export CliBot, not --all).
    const expOut = join(outDir, 'clibot.md')
    const exported = JSON.parse(runCli(['export', '--json', 'CliBot', '--format', 'md', '--out', expOut], {
      DS_BOT_SHELL_DATA: shellData,
      DS_BOT_HOME: '',
      DSH_HOME: '',
    }))
    assert.equal(exported.ok, true)
    assert.equal(exported.format, 'md')
    assert.equal(exported.conversationCount, 1)
    assert.equal(exported.messageCount, 2)
    assert.match(readFileSync(expOut, 'utf8'), /^# CliBot\b/m)
  } finally {
    rmSync(dshRoot, { recursive: true, force: true })
    rmSync(shellData, { recursive: true, force: true })
    rmSync(outDir, { recursive: true, force: true })
  }
})

test('ds-bot CLI export filters [PASS], tool tags, exchangeTurns, group supersede/mirrors, and prefers v4 logs over v3', () => {
  const dshRoot = mkdtempSync(join(tmpdir(), 'ds-bot-cli-parity-dsh-'))
  const home = join(dshRoot, 'bot')
  const outDir = mkdtempSync(join(tmpdir(), 'ds-bot-cli-parity-out-'))
  try {
    const sessDir = join(dshRoot, 'sessions', 'part-parity')
    mkdirSync(join(home, 'ledger'), { recursive: true })
    mkdirSync(sessDir, { recursive: true })
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      exchangeTurns: { 'part-parity': [1] },
      bots: {
        'bot-p': {
          id: 'bot-p',
          name: 'ParityBot',
          segments: [{ sessionId: 'part-parity' }],
        },
      },
      rooms: {
        'room-p': { id: 'room-p', name: 'ParityGroup', members: ['bot-p'] },
      },
    }, null, 2))

    // Write BOTH a legacy v3 session.jsonl (with stale duplicate text) AND a v4 session.v4.jsonl.
    writeFileSync(join(sessDir, 'session.jsonl'), [
      JSON.stringify({ type: 'user/message', time: '2026-01-15T09:00:00Z', data: { source: { kind: 'user' }, content: 'STALE V3 MESSAGE' } }),
    ].join('\n') + '\n')

    const header = { type: 'session', version: 4, id: 'part-parity', createdAt: 1736931600000 }
    const v4Events = [
      // Turn 1: marked in state.exchangeTurns -> assistant reply should be hidden.
      { seq: 1, type: 'turn/start', time: 1736931600500, data: { turn: 1 } },
      { seq: 2, type: 'user/message', time: 1736931601000, data: { source: { kind: 'ds-bot', role: 'exchange' }, content: 'Exchange turn prompt' } },
      { seq: 3, type: 'assistant/message', time: 1736931602000, data: { turn: 1, message: { content: 'Exchange turn reply' } } },
      // Turn 2: bot-triggered relay turn with [PASS] -> should be hidden.
      { seq: 4, type: 'turn/start', time: 1736931602500, data: { turn: 2 } },
      { seq: 5, type: 'user/message', time: 1736931602600, data: { source: { kind: 'ds-bot', role: 'group' }, content: 'Group relay' } },
      { seq: 6, type: 'assistant/message', time: 1736931602700, data: { turn: 2, message: { content: '[PASS]' } } },
      // Turn 3: normal user with image + assistant answer with tool-call tags (stripped).
      { seq: 7, type: 'turn/start', time: 1736931602900, data: { turn: 3 } },
      { seq: 8, type: 'user/message', time: 1736931603000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Real question' }, { type: 'image', attachment: { name: 'diagram.png', mediaType: 'image/png' } }] } },
      { seq: 9, type: 'assistant/message', time: 1736931605000, data: { turn: 3, message: { content: '</DSML invoke>Clean answer' } } },
      // Turn 4: REPLY_KIND ('user-question-reply') structured reply envelope.
      { seq: 10, type: 'turn/start', time: 1736931605500, data: { turn: 4 } },
      {
        seq: 11,
        type: 'user/message',
        time: 1736931606000,
        data: {
          source: { kind: 'user-question-reply' },
          content: JSON.stringify({
            kind: 'answer_to_pending_question',
            tool: 'ask_user',
            callId: 'call_1',
            questions: [{ id: 'q1', question: 'Pick one' }],
            answers: [{ id: 'q1', selected: ['Option A'] }],
          }),
        },
      },
      // Turn 5: attachment-only user message + deliverables/presented -> no duplicate fallback text in Markdown.
      { seq: 12, type: 'turn/start', time: 1736931606500, data: { turn: 5 } },
      { seq: 13, type: 'user/message', time: 1736931607000, data: { source: { kind: 'user' }, content: [{ type: 'image', attachment: { name: 'solo.png', mediaType: 'image/png' } }] } },
      { seq: 14, type: 'deliverables/presented', time: 1736931608000, data: { turn: 5, files: [{ name: 'summary.pdf', path: 'out/summary.pdf', bytes: 512 }] } },
    ]
    writeFileSync(join(sessDir, 'session.v4.jsonl'), serializeSessionLogBuffer(header, v4Events, { compressed: false }))

    // Group ledger with supersede, lifecycle event, and session mirror rows.
    writeFileSync(join(home, 'ledger', 'group-room-p.jsonl'), [
      JSON.stringify({ seq: 1, kind: 'user', text: 'Keep user msg', at: '2026-01-15T10:00:00Z' }),
      JSON.stringify({ seq: 2, botId: 'bot-p', name: 'ParityBot', text: 'Original draft', at: '2026-01-15T10:00:01Z' }),
      JSON.stringify({ seq: 3, event: 'supersede', targetSeq: 2, at: '2026-01-15T10:00:02Z' }),
      JSON.stringify({ seq: 4, botId: 'bot-p', name: 'ParityBot', text: 'Revised reply', at: '2026-01-15T10:00:03Z' }),
      JSON.stringify({ seq: 5, event: 'member-joined', text: 'ParityBot joined', at: '2026-01-15T10:00:04Z' }),
      JSON.stringify({ seq: 6, session: true, botId: 'bot-p', text: 'Mirrored session text', at: '2026-01-15T10:00:05Z' }),
      JSON.stringify({ seq: 7, eventSource: true, sourceName: 'Watch', text: 'System watch event text', at: '2026-01-15T10:00:06Z' }),
    ].join('\n') + '\n')

    const botOut = join(outDir, 'parity-bot.json')
    runCli(['export', '--home', home, '--bot', 'bot-p', '--format', 'json', '--out', botOut, '--json'])
    const botParsed = JSON.parse(readFileSync(botOut, 'utf8'))
    assert.equal(botParsed.messages.length, 5)
    assert.equal(botParsed.messages[0].text, 'Real question')
    assert.equal(botParsed.messages[0].attachments?.[0]?.name, 'diagram.png')
    assert.equal(botParsed.messages[1].text, 'Clean answer')
    assert.equal(botParsed.messages[2].role, 'user')
    assert.match(botParsed.messages[2].text, /Option A/)
    assert.equal(botParsed.messages[3].text, '')
    assert.equal(botParsed.messages[3].attachments?.[0]?.name, 'solo.png')
    assert.equal(botParsed.messages[4].text, '')
    assert.equal(botParsed.messages[4].attachments?.[0]?.name, 'summary.pdf')

    const botMdOut = join(outDir, 'parity-bot.md')
    runCli(['export', '--home', home, '--bot', 'bot-p', '--format', 'md', '--out', botMdOut, '--json'])
    const botMdText = readFileSync(botMdOut, 'utf8')
    assert.equal((botMdText.match(/solo\.png/g) ?? []).length, 1)
    assert.equal((botMdText.match(/summary\.pdf/g) ?? []).length, 1)
    assert.match(botMdText, /^- \[Image\] solo\.png$/m)
    assert.match(botMdText, /^- \[Deliverable\] summary\.pdf$/m)

    const grpOut = join(outDir, 'parity-group.json')
    runCli(['export', '--home', home, '--group', 'room-p', '--format', 'json', '--out', grpOut, '--json'])
    const grpParsed = JSON.parse(readFileSync(grpOut, 'utf8'))
    assert.deepEqual(grpParsed.messages.map(m => m.text), ['Keep user msg', 'Revised reply'])
  } finally {
    rmSync(dshRoot, { recursive: true, force: true })
    rmSync(outDir, { recursive: true, force: true })
  }
})

test('ds-bot CLI backup local target reuses backup-config.json local.dir (with ~ expansion) and retention', () => {
  const { dshRoot, home } = makeCliHome()
  const fakeHome = mkdtempSync(join(tmpdir(), 'ds-bot-cli-tilde-'))
  try {
    const configuredDir = join(fakeHome, 'saved-backups')
    mkdirSync(configuredDir, { recursive: true })
    writeFileSync(join(configuredDir, 'ds-bot-2026-01-01-000000.zip'), 'old-archive')
    writeFileSync(join(home, 'backup-config.json'), JSON.stringify({
      version: 1,
      target: 'local',
      local: { dir: '~/saved-backups' },
      schedule: { retention: 1 },
    }, null, 2))

    const out = JSON.parse(runCli(['backup', '--home', home, '--json'], {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
    }))
    assert.equal(out.ok, true)
    assert.equal(out.location, join(configuredDir, out.filename))
    assert.ok(existsSync(out.location))
    assert.deepEqual(out.pruned, ['ds-bot-2026-01-01-000000.zip'])
    assert.equal(existsSync(join(configuredDir, 'ds-bot-2026-01-01-000000.zip')), false)
  } finally {
    rmSync(dshRoot, { recursive: true, force: true })
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('ds-bot CLI supports --flag=true|false, rejects corrupt backup-config.json, redacts group vault secrets, and merges turn deliverables', () => {
  const { dshRoot, home } = makeCliHome()
  const outDir = mkdtempSync(join(tmpdir(), 'ds-bot-cli-reg-'))
  try {
    // 1. --json=true and --no-sessions=true work properly, and invalid boolean fails.
    const noSessZip = join(outDir, 'no-sessions.zip')
    const backupJson = JSON.parse(runCli(['backup', '--home', home, '--no-sessions=true', '--json=true', '--out', noSessZip]))
    assert.equal(backupJson.ok, true)
    assert.equal(backupJson.includesSessions, false)
    assert.throws(
      () => runCli(['backup', '--home', home, '--json=maybe', '--out', join(outDir, 'bad.zip')]),
      /Invalid boolean value/i,
    )

    // 2. Corrupt backup-config.json must fail loudly instead of silently writing to default dir.
    writeFileSync(join(home, 'backup-config.json'), '{"target":"local"')
    assert.throws(
      () => runCli(['backup', '--home', home]),
      /Invalid JSON/i,
    )
    rmSync(join(home, 'backup-config.json'), { force: true })

    // 3. Group export redacts active secrets and rotated/deleted groupTombstones
    //    (values, names, and purposes) from both plaintext and encrypted secrets.json.
    const secretsPayload = {
      version: 1,
      secrets: [{ id: 's1', name: 'MY_TOKEN', value: 'super-secret-value-9999', scope: 'all' }],
      groupTombstones: [
        {
          name: 'OLD_ROTATED_TOKEN',
          purpose: 'Legacy billing webhook secret',
          value: 'retired-secret-value-7777',
          bots: ['bot-cli'],
          rooms: ['room-cli'],
        },
      ],
    }
    writeFileSync(join(home, 'secrets.json'), JSON.stringify(secretsPayload))
    writeFileSync(join(home, 'ledger', 'group-room-cli.jsonl'), [
      JSON.stringify({
        seq: 1,
        kind: 'user',
        text: 'Leak check: super-secret-value-9999 / retired-secret-value-7777 / OLD_ROTATED_TOKEN / Legacy billing webhook secret',
        fileRefs: [
          {
            name: 'super-secret-value-9999.txt',
            path: '/work/OLD_ROTATED_TOKEN/retired-secret-value-7777.txt',
            mime: 'text/plain',
            attachmentId: 'att-file-1',
          },
        ],
        presented: [
          {
            name: 'Legacy billing webhook secret.pdf',
            path: '/work/super-secret-value-9999/report.pdf',
            description: 'Report for retired-secret-value-7777 and OLD_ROTATED_TOKEN',
            mime: 'application/pdf',
            attachmentId: 'att-pres-1',
          },
        ],
        at: '2026-01-15T10:00:00Z',
      }),
    ].join('\n') + '\n')
    const grpPath = join(outDir, 'redacted-group.md')
    runCli(['export', '--home', home, '--group', 'room-cli', '--format', 'md', '--out', grpPath, '--json'])
    const grpMd = readFileSync(grpPath, 'utf8')
    assert.ok(!grpMd.includes('super-secret-value-9999'), 'active secret value must be redacted in CLI group export')
    assert.ok(!grpMd.includes('retired-secret-value-7777'), 'tombstoned secret value must be redacted in CLI group export')
    assert.ok(!grpMd.includes('OLD_ROTATED_TOKEN'), 'tombstoned secret name must be redacted in CLI group export')
    assert.ok(!grpMd.includes('Legacy billing webhook secret'), 'tombstoned secret purpose must be redacted in CLI group export')
    assert.match(grpMd, /\[secret\]/)

    const grpJsonPath = join(outDir, 'redacted-group.json')
    runCli(['export', '--home', home, '--group', 'room-cli', '--format', 'json', '--out', grpJsonPath, '--json'])
    const grpJsonRaw = readFileSync(grpJsonPath, 'utf8')
    assert.ok(!grpJsonRaw.includes('super-secret-value-9999'), 'active secret value must be redacted in attachment metadata')
    assert.ok(!grpJsonRaw.includes('retired-secret-value-7777'), 'tombstoned secret value must be redacted in attachment metadata')
    assert.ok(!grpJsonRaw.includes('OLD_ROTATED_TOKEN'), 'tombstoned secret name must be redacted in attachment metadata')
    assert.ok(!grpJsonRaw.includes('Legacy billing webhook secret'), 'tombstoned secret purpose must be redacted in attachment metadata')
    const grpJson = JSON.parse(grpJsonRaw)
    assert.equal(grpJson.messages[0].attachments.length, 2)
    assert.equal(grpJson.messages[0].attachments[0].kind, 'file')
    assert.equal(grpJson.messages[0].attachments[0].attachmentId, 'att-file-1')
    assert.equal(grpJson.messages[0].attachments[0].mime, 'text/plain')
    assert.match(grpJson.messages[0].attachments[0].name, /\[secret\]/)
    assert.match(grpJson.messages[0].attachments[0].path, /\[secret\]/)
    assert.equal(grpJson.messages[0].attachments[1].kind, 'deliverable')
    assert.equal(grpJson.messages[0].attachments[1].attachmentId, 'att-pres-1')
    assert.match(grpJson.messages[0].attachments[1].description, /\[secret\]/)

    // Also verify encrypted secrets.json preserves groupTombstones redaction when unlocked via env passphrase.
    const encryptedSecrets = encryptSecrets(secretsPayload, 'vault-pass-1234')
    writeFileSync(join(home, 'secrets.json'), JSON.stringify(encryptedSecrets))
    const encGrpPath = join(outDir, 'redacted-group-enc.md')
    runCli(
      ['export', '--home', home, '--group', 'room-cli', '--format', 'md', '--out', encGrpPath, '--json'],
      { DS_BOT_SECRETS_PASSPHRASE: 'vault-pass-1234' },
    )
    const encGrpMd = readFileSync(encGrpPath, 'utf8')
    assert.ok(!encGrpMd.includes('super-secret-value-9999'), 'encrypted active secret value must be redacted')
    assert.ok(!encGrpMd.includes('retired-secret-value-7777'), 'encrypted tombstoned secret value must be redacted')
    assert.ok(!encGrpMd.includes('OLD_ROTATED_TOKEN'), 'encrypted tombstoned secret name must be redacted')
    assert.ok(!encGrpMd.includes('Legacy billing webhook secret'), 'encrypted tombstoned secret purpose must be redacted')

    // 4. Mixed-turn hidden bot input hides pre-human replies and deliverables merge into owning assistant message.
    const mixedHeader = { type: 'session', version: 4, id: 'part-cli', createdAt: 1736931600000 }
    const mixedEvents = [
      { seq: 1, type: 'turn/start', time: 1736931600000, data: { turn: 1 } },
      { seq: 2, type: 'user/message', time: 1736931601000, data: { source: { kind: 'bot', role: 'request' }, content: 'Internal request' } },
      { seq: 3, type: 'assistant/message', time: 1736931602000, data: { turn: 1, message: { content: 'Hidden pre-human reply' } } },
      { seq: 4, type: 'user/message', time: 1736931603000, data: { source: { kind: 'user' }, content: 'Human steer' } },
      { seq: 5, type: 'deliverables/presented', time: 1736931604000, data: { turn: 1, files: [{ path: '/work/report.pdf', bytes: 100 }] } },
      { seq: 6, type: 'assistant/message', time: 1736931605000, data: { turn: 1, message: { content: 'Final visible answer' } } },
    ]
    writeFileSync(
      join(dshRoot, 'sessions', '_no-cwd', 'part-cli', 'session.v4.jsonl'),
      serializeSessionLogBuffer(mixedHeader, mixedEvents, { compressed: false }),
    )
    const botJsonPath = join(outDir, 'mixed-bot.json')
    runCli(['export', '--home', home, '--bot', 'bot-cli', '--format', 'json', '--out', botJsonPath, '--json'])
    const botExport = JSON.parse(readFileSync(botJsonPath, 'utf8'))
    assert.equal(botExport.messages.length, 2)
    assert.equal(botExport.messages[0].text, 'Human steer')
    assert.equal(botExport.messages[1].text, 'Final visible answer')
    assert.equal(botExport.messages[1].attachments?.[0]?.name, 'report.pdf')
  } finally {
    rmSync(dshRoot, { recursive: true, force: true })
    rmSync(outDir, { recursive: true, force: true })
  }
})

test('ds-bot CLI isolates --home from ambient DSH_HOME, supports --dsh-home, and preserves DS_BOT_HOME+DSH_HOME pairing', () => {
  const { dshRoot, home } = makeCliHome()
  const liveDsh = mkdtempSync(join(tmpdir(), 'ds-bot-cli-live-dsh-'))
  const stagingRoot = mkdtempSync(join(tmpdir(), 'ds-bot-cli-staging-'))
  const flatDsh = mkdtempSync(join(tmpdir(), 'ds-bot-cli-flat-dsh-'))
  const outDir = mkdtempSync(join(tmpdir(), 'ds-bot-cli-dsh-out-'))
  try {
    // 1. Place a live session under ambient DSH_HOME and run backup + replace restore against --home staging.
    const liveSessDir = join(liveDsh, 'sessions', '_no-cwd', 'live-part')
    mkdirSync(liveSessDir, { recursive: true })
    const liveSessFile = join(liveSessDir, 'session.v4.jsonl')
    writeFileSync(liveSessFile, 'live-session-sentinel\n')

    const archiveOut = join(outDir, 'staging-backup.zip')
    runCli(['backup', '--home', home, '--out', archiveOut, '--json'], { DSH_HOME: liveDsh })
    const stagingHome = join(stagingRoot, 'bot')
    runCli(['restore', archiveOut, '--home', stagingHome, '--mode', 'replace', '--json'], { DSH_HOME: liveDsh })
    assert.equal(readFileSync(liveSessFile, 'utf8'), 'live-session-sentinel\n', 'ambient DSH_HOME/sessions must not be overwritten or deleted when --home is passed')
    assert.ok(existsSync(join(stagingRoot, 'sessions', '_no-cwd', 'part-cli', 'session.v4.jsonl')), 'restored sessions must land under --home parent, not ambient DSH_HOME')

    // 2. Place a session only under liveDsh (not under dirname(home)):
    //    - --home + --dsh-home explicitly targets liveDsh
    //    - DS_BOT_HOME + DSH_HOME env pairing continues to target liveDsh
    const customSessDir = join(liveDsh, 'sessions', '_no-cwd', 'part-cli')
    mkdirSync(customSessDir, { recursive: true })
    const header = { type: 'session', version: 4, id: 'part-cli', createdAt: 1736931600000 }
    const events = [
      { seq: 1, type: 'turn/start', time: 1736931600000, data: { turn: 1 } },
      { seq: 2, type: 'user/message', time: 1736931601000, data: { source: { kind: 'user' }, content: 'From DSH_HOME' } },
    ]
    writeFileSync(join(customSessDir, 'session.v4.jsonl'), serializeSessionLogBuffer(header, events, { compressed: false }))
    rmSync(join(dshRoot, 'sessions'), { recursive: true, force: true })

    const exportFlagOut = join(outDir, 'from-dsh-flag.json')
    runCli(['export', '--home', home, '--dsh-home', liveDsh, '--bot', 'bot-cli', '--format', 'json', '--out', exportFlagOut, '--json'])
    assert.deepEqual(JSON.parse(readFileSync(exportFlagOut, 'utf8')).messages.map(m => m.text), ['From DSH_HOME'])

    const exportEnvOut = join(outDir, 'from-dsh-env-pair.json')
    runCli(['export', '--bot', 'bot-cli', '--format', 'json', '--out', exportEnvOut, '--json'], {
      DS_BOT_HOME: home,
      DSH_HOME: liveDsh,
    })
    assert.deepEqual(JSON.parse(readFileSync(exportEnvOut, 'utf8')).messages.map(m => m.text), ['From DSH_HOME'])

    // 3. When state.json sits directly inside DSH_HOME (no bot/ subdir), dshHome must stay DSH_HOME (not dirname(DSH_HOME)).
    writeFileSync(join(flatDsh, 'state.json'), readFileSync(join(home, 'state.json')))
    const flatSessDir = join(flatDsh, 'sessions', '_no-cwd', 'part-cli')
    mkdirSync(flatSessDir, { recursive: true })
    const flatEvents = [
      { seq: 1, type: 'turn/start', time: 1736931600000, data: { turn: 1 } },
      { seq: 2, type: 'user/message', time: 1736931601000, data: { source: { kind: 'user' }, content: 'From flat DSH_HOME' } },
    ]
    writeFileSync(join(flatSessDir, 'session.v4.jsonl'), serializeSessionLogBuffer(header, flatEvents, { compressed: false }))
    const flatExportOut = join(outDir, 'from-flat-dsh.json')
    runCli(['export', '--bot', 'bot-cli', '--format', 'json', '--out', flatExportOut, '--json'], {
      DSH_HOME: flatDsh,
      DS_BOT_HOME: '',
    })
    assert.deepEqual(JSON.parse(readFileSync(flatExportOut, 'utf8')).messages.map(m => m.text), ['From flat DSH_HOME'])

    // 4. restore --json with missing archive path must exit 2 and emit valid JSON to stdout.
    const res = spawnSync(process.execPath, [CLI_PATH, 'restore', '--home', home, '--json'], {
      encoding: 'utf8',
    })
    assert.equal(res.status, 2)
    const errPayload = JSON.parse(res.stdout)
    assert.equal(errPayload.ok, false)
    assert.match(errPayload.error, /specify an archive path/i)
  } finally {
    rmSync(dshRoot, { recursive: true, force: true })
    rmSync(liveDsh, { recursive: true, force: true })
    rmSync(stagingRoot, { recursive: true, force: true })
    rmSync(flatDsh, { recursive: true, force: true })
    rmSync(outDir, { recursive: true, force: true })
  }
})

test('ds-bot CLI export uses exact flat session suffix matching and validates session header id', () => {
  const { dshRoot, home } = makeCliHome()
  const outDir = mkdtempSync(join(tmpdir(), 'ds-bot-cli-flat-match-'))
  try {
    rmSync(join(dshRoot, 'sessions'), { recursive: true, force: true })
    const sessionsRoot = join(dshRoot, 'sessions')
    mkdirSync(sessionsRoot, { recursive: true })

    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      bots: {
        'bot-1': { id: 'bot-1', name: 'BotOne', segments: [{ sessionId: 'sess1' }] },
        'bot-2': { id: 'bot-2', name: 'BotTwo', segments: [{ sessionId: 'sess2' }] },
        'bot-3': { id: 'bot-3', name: 'BotThree', segments: [{ sessionId: 'sess3' }] },
      },
      rooms: {},
    }, null, 2))

    // 1. Flat files: sess1.v4.jsonl alongside colliding a-sess1.v4.jsonl and non-exact suffix variants.
    writeFileSync(
      join(sessionsRoot, 'sess1.v4.jsonl'),
      serializeSessionLogBuffer(
        { type: 'session', version: 4, id: 'sess1', createdAt: 1736931600000 },
        [
          { seq: 1, type: 'turn/start', time: 1736931600000, data: { turn: 1 } },
          { seq: 2, type: 'user/message', time: 1736931601000, data: { source: { kind: 'user' }, content: 'Real sess1 message' } },
        ],
        { compressed: false },
      ),
    )
    writeFileSync(
      join(sessionsRoot, 'a-sess1.v4.jsonl'),
      serializeSessionLogBuffer(
        { type: 'session', version: 4, id: 'a-sess1', createdAt: 1736931600000 },
        [
          { seq: 1, type: 'turn/start', time: 1736931600000, data: { turn: 1 } },
          { seq: 2, type: 'user/message', time: 1736931601000, data: { source: { kind: 'user' }, content: 'Colliding a-sess1 message' } },
        ],
        { compressed: false },
      ),
    )
    writeFileSync(
      join(sessionsRoot, 'foo-sess1.extra.v4.jsonl'),
      serializeSessionLogBuffer(
        { type: 'session', version: 4, id: 'sess1', createdAt: 1736931600000 },
        [
          { seq: 3, type: 'user/message', time: 1736931602000, data: { source: { kind: 'user' }, content: 'Unanchored suffix leak' } },
        ],
        { compressed: false },
      ),
    )
    writeFileSync(
      join(sessionsRoot, 'sess1.extra.v4.jsonl'),
      serializeSessionLogBuffer(
        { type: 'session', version: 4, id: 'sess1', createdAt: 1736931600000 },
        [
          { seq: 4, type: 'user/message', time: 1736931603000, data: { source: { kind: 'user' }, content: 'Extra segment leak' } },
        ],
        { compressed: false },
      ),
    )

    const bot1Out = join(outDir, 'bot-1.json')
    runCli(['export', '--home', home, '--bot', 'bot-1', '--format', 'json', '--out', bot1Out, '--json'])
    const bot1Export = JSON.parse(readFileSync(bot1Out, 'utf8'))
    assert.deepEqual(bot1Export.messages.map(m => m.text), ['Real sess1 message'])

    // 2. Canonical directory with mismatched header.id must be rejected instead of exporting foreign events.
    const sess2Dir = join(sessionsRoot, '_no-cwd', 'sess2')
    mkdirSync(sess2Dir, { recursive: true })
    writeFileSync(
      join(sess2Dir, 'session.v4.jsonl'),
      serializeSessionLogBuffer(
        { type: 'session', version: 4, id: 'foreign-session', createdAt: 1736931600000 },
        [
          { seq: 1, type: 'turn/start', time: 1736931600000, data: { turn: 1 } },
          { seq: 2, type: 'user/message', time: 1736931601000, data: { source: { kind: 'user' }, content: 'Foreign session text' } },
        ],
        { compressed: false },
      ),
    )
    const bot2Res = spawnSync(process.execPath, [
      CLI_PATH, 'export', '--home', home, '--bot', 'bot-2', '--format', 'json', '--out', join(outDir, 'bot-2.json'), '--json',
    ], { encoding: 'utf8' })
    assert.notEqual(bot2Res.status, 0)
    const bot2Err = JSON.parse(bot2Res.stdout)
    assert.equal(bot2Err.ok, false)
    assert.match(bot2Err.error, /no readable.*session/i)

    // 3. Prefixed flat file with matching header.id works, while sibling with mismatched header.id is ignored.
    writeFileSync(
      join(sessionsRoot, '20260115-sess3.v4.jsonl'),
      serializeSessionLogBuffer(
        { type: 'session', version: 4, id: 'sess3', createdAt: 1736931600000 },
        [
          { seq: 1, type: 'turn/start', time: 1736931600000, data: { turn: 1 } },
          { seq: 2, type: 'user/message', time: 1736931601000, data: { source: { kind: 'user' }, content: 'Prefixed sess3 message' } },
        ],
        { compressed: false },
      ),
    )
    writeFileSync(
      join(sessionsRoot, 'other-sess3.v4.jsonl'),
      serializeSessionLogBuffer(
        { type: 'session', version: 4, id: 'other-sess3', createdAt: 1736931600000 },
        [
          { seq: 1, type: 'turn/start', time: 1736931600000, data: { turn: 1 } },
          { seq: 2, type: 'user/message', time: 1736931601000, data: { source: { kind: 'user' }, content: 'Mismatched other-sess3 message' } },
        ],
        { compressed: false },
      ),
    )
    const bot3Out = join(outDir, 'bot-3.json')
    runCli(['export', '--home', home, '--bot', 'bot-3', '--format', 'json', '--out', bot3Out, '--json'])
    const bot3Export = JSON.parse(readFileSync(bot3Out, 'utf8'))
    assert.deepEqual(bot3Export.messages.map(m => m.text), ['Prefixed sess3 message'])
  } finally {
    rmSync(dshRoot, { recursive: true, force: true })
    rmSync(outDir, { recursive: true, force: true })
  }
})

test('CLI export --bot resolves session directories encoded with encodeDshSegment', () => {
  const dshRoot = mkdtempSync(join(tmpdir(), 'ds-bot-cli-encoded-sess-'))
  const home = join(dshRoot, 'bot')
  const outDir = mkdtempSync(join(tmpdir(), 'ds-bot-cli-encoded-out-'))
  const specialSessionId = 'sess:alpha/1'
  const encodedDirName = 'sess~003Aalpha~002F1'
  try {
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      bots: {
        'bot-enc': { id: 'bot-enc', name: 'EncodedBot', sessionId: specialSessionId },
      },
      rooms: {},
    }))
    const sessDir = join(dshRoot, 'sessions', '_no-cwd', encodedDirName)
    mkdirSync(sessDir, { recursive: true })
    writeFileSync(
      join(sessDir, 'session.v4.jsonl'),
      serializeSessionLogBuffer(
        { type: 'session', version: 4, id: specialSessionId, createdAt: 1736931600000 },
        [
          { seq: 1, type: 'turn/start', time: 1736931600000, data: { turn: 1 } },
          { seq: 2, type: 'user/message', time: 1736931601000, data: { source: { kind: 'user' }, content: 'Encoded session message' } },
        ],
        { compressed: false },
      ),
    )

    const outPath = join(outDir, 'bot-enc.json')
    runCli(['export', '--home', home, '--bot', 'bot-enc', '--format', 'json', '--out', outPath, '--json'])
    const exported = JSON.parse(readFileSync(outPath, 'utf8'))
    assert.deepEqual(exported.messages.map(m => m.text), ['Encoded session message'])
  } finally {
    rmSync(dshRoot, { recursive: true, force: true })
    rmSync(outDir, { recursive: true, force: true })
  }
})

test('CLI restore rejects conflicting --merge and --mode replace flags', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-cli-conflict-'))
  try {
    const fakeZip = join(dir, 'backup.zip')
    writeFileSync(fakeZip, 'not-even-read')
    const proc = spawnSync(
      process.execPath,
      [CLI_PATH, 'restore', fakeZip, '--home', join(dir, 'bot'), '--merge', '--mode', 'replace', '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(proc.status, 2, 'conflicting --merge and --mode replace must exit with usage code 2')
    const parsed = JSON.parse(proc.stdout)
    assert.equal(parsed.ok, false)
    assert.match(parsed.error, /conflicting options.*--merge.*--mode replace/i)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CLI merge restore preserves exchangeTurns so hidden bot-to-bot turns stay hidden on ds-bot export', () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-cli-exchange-turns-'))
  try {
    const srcDsh = join(root, 'src-dsh')
    const srcHome = join(srcDsh, 'bot')
    const dstDsh = join(root, 'dst-dsh')
    const dstHome = join(dstDsh, 'bot')
    const archivePath = join(root, 'backup.zip')
    const exportPath = join(root, 'exported.json')

    mkdirSync(srcHome, { recursive: true })
    const sid = 'sess-b2b-1'
    writeFileSync(join(srcHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: {
        'bot-b2b': {
          id: 'bot-b2b',
          name: 'RelayBot',
          sessionId: sid,
          segments: [{ sessionId: sid }],
        },
      },
      rooms: {},
      exchangeTurns: {
        [sid]: [2],
      },
    }))
    const sessDir = join(srcDsh, 'sessions', '_no-cwd', sid)
    mkdirSync(sessDir, { recursive: true })
    writeFileSync(
      join(sessDir, 'session.v4.jsonl'),
      serializeSessionLogBuffer(
        { type: 'session', version: 4, id: sid, createdAt: 1736931600000 },
        [
          { seq: 1, type: 'turn/start', time: 1736931600000, data: { turn: 1 } },
          { seq: 2, type: 'user/message', time: 1736931601000, data: { source: { kind: 'user' }, content: 'Hello human turn' } },
          { seq: 3, type: 'assistant/message', time: 1736931602000, data: { turn: 1, message: { content: 'Visible reply' } } },
          // Turn 2 is a pure bot-to-bot exchange turn (no human message in turn 2)
          { seq: 4, type: 'turn/start', time: 1736931603000, data: { turn: 2 } },
          { seq: 5, type: 'assistant/message', time: 1736931604000, data: { turn: 2, message: { content: 'Hidden internal bot-to-bot reply' } } },
        ],
        { compressed: false },
      ),
    )

    // Back up source workspace
    runCli(['backup', '--home', srcHome, '--dsh-home', srcDsh, '--out', archivePath, '--json'])

    // Prepare destination workspace with an existing unrelated Bot
    mkdirSync(dstHome, { recursive: true })
    writeFileSync(join(dstHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { 'bot-existing': { id: 'bot-existing', name: 'Existing' } },
      rooms: {},
    }))

    // Merge restore into destination workspace
    runCli(['restore', archivePath, '--home', dstHome, '--dsh-home', dstDsh, '--mode', 'merge', '--json'])

    const restoredState = JSON.parse(readFileSync(join(dstHome, 'state.json'), 'utf8'))
    assert.deepEqual(restoredState.exchangeTurns?.[sid], [2])

    // Export merged Bot and verify the pure bot-to-bot turn stays hidden
    runCli(['export', '--home', dstHome, '--dsh-home', dstDsh, '--bot', 'bot-b2b', '--format', 'json', '--out', exportPath, '--json'])
    const exported = JSON.parse(readFileSync(exportPath, 'utf8'))
    assert.deepEqual(exported.messages.map(m => m.text), ['Hello human turn', 'Visible reply'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CLI backup rejects combining --out with an explicit non-local --target', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-cli-out-target-'))
  try {
    const home = join(dir, 'bot')
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, bots: {}, rooms: {} }))
    for (const target of ['s3', 'webdav']) {
      const outPath = join(dir, `${target}.zip`)
      const proc = spawnSync(
        process.execPath,
        [CLI_PATH, 'backup', '--home', home, '--target', target, '--out', outPath, '--json'],
        { encoding: 'utf8' },
      )
      assert.equal(proc.status, 2, `--out with --target ${target} must exit with code 2`)
      const parsed = JSON.parse(proc.stdout)
      assert.equal(parsed.ok, false)
      assert.match(parsed.error, /cannot combine --out with --target/i)
      assert.equal(existsSync(outPath), false, 'archive must not be written when flags conflict')
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CLI backup surfaces warnings and exits non-zero when session log validation fails (verified=false)', () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-cli-unverified-'))
  try {
    const home = join(root, 'bot')
    const badSessDir = join(root, 'sessions', '_no-cwd', 'sess-corrupt')
    mkdirSync(home, { recursive: true })
    mkdirSync(badSessDir, { recursive: true })
    writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, bots: {}, rooms: {} }))
    writeFileSync(join(badSessDir, 'session.v4.jsonl'), 'not valid jsonl at all\n')

    const jsonOut = join(root, 'unverified-json.zip')
    const jsonProc = spawnSync(
      process.execPath,
      [CLI_PATH, 'backup', '--home', home, '--dsh-home', root, '--out', jsonOut, '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(jsonProc.status, 1, 'unverified backup must exit with non-zero status')
    const payload = JSON.parse(jsonProc.stdout)
    assert.equal(payload.ok, false)
    assert.equal(payload.verified, false)
    assert.ok(Array.isArray(payload.warnings) && payload.warnings.length > 0, 'JSON summary must include warnings')

    const textOut = join(root, 'unverified-text.zip')
    const textProc = spawnSync(
      process.execPath,
      [CLI_PATH, 'backup', '--home', home, '--dsh-home', root, '--out', textOut],
      { encoding: 'utf8' },
    )
    assert.equal(textProc.status, 1, 'unverified backup in text mode must exit with non-zero status')
    assert.match(textProc.stdout, /\[UNVERIFIED\]/)
    assert.match(textProc.stderr, /Warning:/i)
    assert.match(textProc.stderr, /unverified/i)

    // Rotation target (--dir + --retention 1): must NOT upload the unverified archive or prune existing valid backups.
    const backupDir = join(root, 'backups')
    mkdirSync(backupDir, { recursive: true })
    const existingValid = join(backupDir, 'ds-bot-2026-01-01-000000-000-abc123.zip')
    writeFileSync(existingValid, Buffer.from('valid-backup-placeholder'))
    const rotateProc = spawnSync(
      process.execPath,
      [CLI_PATH, 'backup', '--home', home, '--dsh-home', root, '--dir', backupDir, '--retention', '1', '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(rotateProc.status, 1, 'unverified rotation backup must exit with non-zero status')
    const rotatePayload = JSON.parse(rotateProc.stdout)
    assert.equal(rotatePayload.ok, false)
    assert.equal(rotatePayload.verified, false)
    assert.equal(rotatePayload.location, '')
    assert.deepEqual(rotatePayload.pruned, [])
    assert.equal(existsSync(existingValid), true, 'existing valid backup must not be pruned by an unverified run')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CLI export writes transcripts with mode 0o600 on POSIX', () => {
  if (process.platform === 'win32') return
  const { dshRoot, home } = makeCliHome()
  const outFile = join(dshRoot, 'private-export.md')
  try {
    // Pre-create with 0o644 to verify overwrite also tightens permissions to 0o600.
    writeFileSync(outFile, 'old', { mode: 0o644 })
    chmodSync(outFile, 0o644)

    const proc = spawnSync(
      process.execPath,
      [CLI_PATH, 'export', '--bot', 'bot-cli', '--format', 'md', '--out', outFile, '--home', home, '--dsh-home', dshRoot, '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(proc.status, 0, proc.stderr)
    assert.equal(statSync(outFile).mode & 0o777, 0o600, 'exported transcript must be mode 0o600')
  } finally {
    rmSync(dshRoot, { recursive: true, force: true })
  }
})

test('CLI backup rejects invalid --retention with exit 2 and validates remote credentials before archiving', () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-cli-validate-'))
  try {
    const home = join(root, 'bot')
    mkdirSync(home, { recursive: true })
    // Intentionally omit state.json so if createBackupArchive ran first, it would fail with "state.json is missing".
    for (const badVal of ['abc', '-1', '1.5']) {
      const proc = spawnSync(
        process.execPath,
        [CLI_PATH, 'backup', '--home', home, '--dsh-home', root, '--retention', badVal, '--json'],
        { encoding: 'utf8' },
      )
      assert.equal(proc.status, 2, `invalid --retention ${badVal} must exit 2`)
      const payload = JSON.parse(proc.stdout)
      assert.equal(payload.ok, false)
      assert.match(payload.error, /Invalid --retention/i)
    }

    // Remote S3 target with encrypted secrets.json and no env credentials must fail on vault/credentials BEFORE checking state.json.
    writeFileSync(join(home, 'backup-config.json'), JSON.stringify({
      target: 's3',
      s3: { endpoint: 'https://s3.example.test', bucket: 'my-bucket', region: 'us-east-1', prefix: 'ds-bot/' },
    }))
    const encryptedVault = encryptSecrets({ version: 1, secrets: [] }, 'vault-secret-pass')
    writeFileSync(join(home, 'secrets.json'), JSON.stringify(encryptedVault))
    const s3Proc = spawnSync(
      process.execPath,
      [CLI_PATH, 'backup', '--home', home, '--dsh-home', root, '--target', 's3', '--json'],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          DS_BOT_BACKUP_S3_ACCESS_KEY: '',
          DS_BOT_BACKUP_S3_SECRET_KEY: '',
          DS_BOT_SECRETS_PASSPHRASE: '',
          DS_BOT_SECRETS_PASSPHRASE_FILE: '',
        },
      },
    )
    assert.equal(s3Proc.status, 1)
    const s3Payload = JSON.parse(s3Proc.stdout)
    assert.equal(s3Payload.ok, false)
    assert.match(s3Payload.error, /Remote backup credentials|encrypted/i)
    assert.doesNotMatch(s3Payload.error, /state\.json is missing/i, 'must validate remote credentials before archiving')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CLI backup --with-secrets supports separate DS_BOT_SECRETS_PASSPHRASE and archive --passphrase', () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-cli-sep-pass-'))
  try {
    const home = join(root, 'bot')
    const outZip = join(root, 'out.zip')
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, bots: {}, rooms: {} }))
    const vaultPass = 'cli-vault-pass-1234'
    const archivePass = 'cli-archive-pass-5678'
    writeFileSync(
      join(home, 'secrets.json'),
      JSON.stringify(encryptSecrets({ version: 1, secrets: [{ name: 'TOK', value: 'v-cli-sep', purpose: 'p', scope: 'all' }] }, vaultPass)),
    )

    const proc = spawnSync(
      process.execPath,
      [CLI_PATH, 'backup', '--with-secrets', '--passphrase', archivePass, '--out', outZip, '--home', home, '--dsh-home', root, '--json'],
      {
        encoding: 'utf8',
        env: { ...process.env, DS_BOT_SECRETS_PASSPHRASE: vaultPass },
      },
    )
    assert.equal(proc.status, 0, proc.stderr || proc.stdout)
    const payload = JSON.parse(proc.stdout)
    assert.equal(payload.ok, true)
    assert.equal(payload.includesSecrets, true)
    const archivedSecrets = JSON.parse(readZipBuffer(readFileSync(outZip)).get('bot-home/secrets.json').toString('utf8'))
    assert.equal(decryptSecrets(archivedSecrets, archivePass).secrets[0].value, 'v-cli-sep')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CLI resolveBotHome does not fall back to existing production homes when --dsh-home or DSH_HOME targets a fresh directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-cli-fresh-dsh-'))
  try {
    // 1. Create a source backup archive
    const srcDsh = join(root, 'src-dsh')
    const srcHome = join(srcDsh, 'bot')
    mkdirSync(join(srcDsh, 'sessions', '_no-cwd', 'sess-src'), { recursive: true })
    mkdirSync(srcHome, { recursive: true })
    writeFileSync(join(srcHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { restored: { id: 'restored', name: 'RestoredBot', sessionId: 'sess-src' } },
      rooms: {},
    }, null, 2))
    writeFileSync(
      join(srcDsh, 'sessions', '_no-cwd', 'sess-src', 'session.v4.jsonl'),
      '{"type":"session","version":4,"id":"sess-src"}\n',
    )
    const archivePath = join(root, 'backup.zip')
    const backupRun = spawnSync(
      process.execPath,
      [CLI_PATH, 'backup', '--home', srcHome, '--dsh-home', srcDsh, '--out', archivePath, '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(backupRun.status, 0, backupRun.stderr || backupRun.stdout)

    // 2. Populate fake production homes in HOME (.ds-bot/bot, .dsh/bot) and DS_BOT_SHELL_DATA
    const fakeHome = join(root, 'fake-user-home')
    const prodDsBot = join(fakeHome, '.ds-bot', 'bot')
    const prodDsh = join(fakeHome, '.dsh', 'bot')
    const prodDesktop = join(root, 'desktop-data')
    const prodDesktopBot = join(prodDesktop, 'bot')
    for (const dir of [prodDsBot, prodDsh, prodDesktopBot]) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'state.json'), JSON.stringify({
        version: 1,
        bots: { prod: { id: 'prod', name: 'ProductionBot' } },
        rooms: {},
      }, null, 2))
    }

    const baseEnv = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      DS_BOT_SHELL_DATA: prodDesktop,
      DS_BOT_HOME: '',
      DSH_HOME: '',
    }

    // 3. Restore using --dsh-home pointing to a fresh directory (no --home)
    const freshFlagDsh = join(root, 'fresh-flag-dsh')
    const flagRestore = spawnSync(
      process.execPath,
      [CLI_PATH, 'restore', archivePath, '--dsh-home', freshFlagDsh, '--mode', 'replace', '--json'],
      { encoding: 'utf8', env: baseEnv },
    )
    assert.equal(flagRestore.status, 0, flagRestore.stderr || flagRestore.stdout)
    const flagRestoredState = JSON.parse(readFileSync(join(freshFlagDsh, 'bot', 'state.json'), 'utf8'))
    assert.equal(Boolean(flagRestoredState.bots?.restored), true)
    assert.equal(existsSync(join(freshFlagDsh, 'sessions', '_no-cwd', 'sess-src', 'session.v4.jsonl')), true)

    // 4. Restore using DSH_HOME env pointing to a fresh directory (no --home)
    const freshEnvDsh = join(root, 'fresh-env-dsh')
    const envRestore = spawnSync(
      process.execPath,
      [CLI_PATH, 'restore', archivePath, '--mode', 'replace', '--json'],
      { encoding: 'utf8', env: { ...baseEnv, DSH_HOME: freshEnvDsh } },
    )
    assert.equal(envRestore.status, 0, envRestore.stderr || envRestore.stdout)
    const envRestoredState = JSON.parse(readFileSync(join(freshEnvDsh, 'bot', 'state.json'), 'utf8'))
    assert.equal(Boolean(envRestoredState.bots?.restored), true)
    assert.equal(existsSync(join(freshEnvDsh, 'sessions', '_no-cwd', 'sess-src', 'session.v4.jsonl')), true)

    // 5. All production homes must remain completely untouched
    for (const dir of [prodDsBot, prodDsh, prodDesktopBot]) {
      const prodState = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
      assert.deepEqual(Object.keys(prodState.bots), ['prod'])
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})




