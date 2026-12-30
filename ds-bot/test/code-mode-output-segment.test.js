import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import { ScriptOutputLedger } from '../src/host/code-mode/output.js'

test('ledger: long callId/sessionId segments stay under filesystem NAME_MAX (issue #4884)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-seg-'))
  try {
    // 1) Short ids keep their sanitized form unchanged (regression guard).
    const short = new ScriptOutputLedger({ logDir: dir, sessionId: 'sess/1', callId: 'call:1' })
    assert.equal(basename(short.logPath), 'call_1.log')

    // 2) A >255-byte callId used to fail with ENAMETOOLONG when opening the log.
    const longCallId = `call_${'x'.repeat(500)}_tail`
    const ledger = new ScriptOutputLedger({ logDir: dir, sessionId: 'sess-long', callId: longCallId })
    assert.ok(
      Buffer.byteLength(basename(ledger.logPath), 'utf8') <= 255,
      `log filename segment must stay <= 255 bytes, got ${Buffer.byteLength(basename(ledger.logPath), 'utf8')}`,
    )
    ledger.writeLogSection('header', 'body')
    assert.ok(existsSync(ledger.logPath))
    assert.match(readFileSync(ledger.logPath, 'utf8'), /body/)

    // 3) Deterministic: the same callId always maps to the same segment.
    const again = new ScriptOutputLedger({ logDir: dir, sessionId: 'sess-long', callId: longCallId })
    assert.equal(again.logPath, ledger.logPath)

    // 4) Long ids sharing a prefix must not collide onto one log file.
    const shared = `shared-prefix-${'y'.repeat(200)}`
    const alpha = new ScriptOutputLedger({ logDir: dir, sessionId: 's', callId: `${shared}-alpha` })
    const beta = new ScriptOutputLedger({ logDir: dir, sessionId: 's', callId: `${shared}-beta` })
    assert.notEqual(alpha.logPath, beta.logPath)
    alpha.writeLogSection('header', 'alpha-body')
    beta.writeLogSection('header', 'beta-body')
    assert.match(readFileSync(alpha.logPath, 'utf8'), /alpha-body/)
    assert.match(readFileSync(beta.logPath, 'utf8'), /beta-body/)

    // 5) Long session ids are bounded too (the session directory is a segment).
    const longSession = new ScriptOutputLedger({
      logDir: dir,
      sessionId: `session:${'z'.repeat(400)}`,
      callId: 'c',
    })
    assert.ok(
      Buffer.byteLength(basename(longSession.sessionLogDir), 'utf8') <= 255,
      'session directory segment must stay <= 255 bytes',
    )
    longSession.writeLogSection('header', 'session-body')
    assert.ok(existsSync(longSession.logPath))

    // 6) Long non-ASCII callIds sanitize to ASCII and stay bounded.
    const unicode = new ScriptOutputLedger({ logDir: dir, sessionId: 's', callId: `call_${'あ'.repeat(300)}` })
    const unicodeName = basename(unicode.logPath)
    assert.match(unicodeName, /^[\x20-\x7E]+\.log$/)
    assert.ok(Buffer.byteLength(unicodeName, 'utf8') <= 255)
    unicode.writeLogSection('header', 'unicode-body')
    assert.ok(existsSync(unicode.logPath))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})