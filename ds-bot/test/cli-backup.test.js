import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readZipBuffer } from '../src/host/zip.js'
import { serializeSessionLogBuffer } from '../src/host/session-log-repair.js'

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
  mkdirSync(join(dshRoot, 'sessions', 'part-cli'), { recursive: true })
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
  // Real DSH session log file for Bot CLI export
  writeFileSync(join(dshRoot, 'sessions', 'part-cli', 'session.jsonl'), [
    JSON.stringify({ type: 'user/message', time: '2026-01-15T09:00:00Z', data: { source: { kind: 'user' }, content: 'Hello from DSH session' } }),
    JSON.stringify({ type: 'assistant/message', time: '2026-01-15T09:00:03Z', data: { message: { content: 'Reply from CliBot' } } }),
  ].join('\n') + '\n')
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
  const dstHome = mkdtempSync(join(tmpdir(), 'ds-bot-cli-restore-'))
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
    rmSync(dstHome, { recursive: true, force: true })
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

    // 4. Duplicate Bot and group display names must be deduplicated in bulk --all ZIP export.
    const allPath = join(outDir, 'all.zip')
    const allRes = JSON.parse(runCli(['export', '--home', home, '--all', '--format', 'md', '--out', allPath, '--json']))
    assert.equal(allRes.ok, true)
    assert.equal(allRes.conversationCount, 4)
    const allEntries = readZipBuffer(readFileSync(allPath))
    assert.equal(allEntries.size, 4, 'all 4 conversations must produce unique ZIP entries')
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
    const restoreTarget = mkdtempSync(join(tmpdir(), 'ds-bot-cli-merge-pos-'))
    try {
      const restored = JSON.parse(runCli(['restore', '--json', '--merge', archiveOut, '--home', restoreTarget]))
      assert.equal(restored.ok, true)
      assert.equal(restored.report.mode, 'merge')
      assert.deepEqual(restored.report.addedBots, ['bot-cli'])
    } finally {
      rmSync(restoreTarget, { recursive: true, force: true })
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

