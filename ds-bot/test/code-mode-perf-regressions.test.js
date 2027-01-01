import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { mountAgentLoopTestDependencies, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'

import * as codeMode from '../code-mode.js'
import {
  buildToolCatalog,
  buildToolDocsMap,
  describeToolCatalog,
  fingerprintToolCatalog,
} from '../src/host/code-mode/discovery.js'
import { ScriptOutputLedger } from '../src/host/code-mode/output.js'
import {
  DEFAULT_MAX_IDLE_WORKERS,
  ScriptWorkerPool,
} from '../src/host/code-mode/sandbox-host.js'

function waitForExit(child, timeoutMs = 3000) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(`child pid=${child.pid} did not exit within ${timeoutMs}ms`))
    }, timeoutMs)
    const onExit = () => {
      cleanup()
      resolve()
    }
    const cleanup = () => {
      clearTimeout(timer)
      child.off('exit', onExit)
    }
    child.once('exit', onExit)
  })
}

describe('code-mode perf regressions: output.js lazy session log eviction', () => {
  it('avoids readdirSync/statSync per writeLogSection under budget while preserving redaction', (t) => {
    const logDir = fs.mkdtempSync(join(tmpdir(), 'dsb-cm-out-fresh-'))
    t.after(() => { try { fs.rmSync(logDir, { recursive: true, force: true }) } catch {} })

    const secret = 'sk-secret-placeholder-12345'
    const readdirSpy = t.mock.method(fs, 'readdirSync')
    const statSpy = t.mock.method(fs, 'statSync')

    const ledger = new ScriptOutputLedger({
      logDir,
      sessionId: 'fresh-session',
      callId: 'call-1',
      maxSessionLogBytes: 64 * 1024,
      redact: text => String(text).replaceAll(secret, '[REDACTED]'),
    })

    for (let i = 0; i < 50; i += 1) {
      ledger.writeLogSection(`r${i} bash`, `chunk ${i} with ${secret}`)
    }

    assert.equal(readdirSpy.mock.callCount(), 0, 'fresh dir writes under budget must not call readdirSync')
    assert.equal(statSpy.mock.callCount(), 0, 'fresh dir writes under budget must not call statSync')
    assert.equal(ledger._sessionDirBytes, ledger.activeLogBytes)
    assert.ok(ledger.activeLogBytes > 0)

    t.mock.restoreAll()
    assert.equal(fs.statSync(ledger.logPath).size, ledger.activeLogBytes)
    const content = fs.readFileSync(ledger.logPath, 'utf8')
    assert.equal(content.includes(secret), false)
    assert.equal(content.includes('[REDACTED]'), true)
    ledger.close()
  })

  it('scans pre-existing session dir at most once under budget across repeated writes', (t) => {
    const logDir = fs.mkdtempSync(join(tmpdir(), 'dsb-cm-out-pre-'))
    t.after(() => { try { fs.rmSync(logDir, { recursive: true, force: true }) } catch {} })

    const sessionDir = join(logDir, 'pre-session')
    fs.mkdirSync(sessionDir, { recursive: true })
    for (let i = 0; i < 10; i += 1) {
      fs.writeFileSync(join(sessionDir, `old-${i}.log`), 'x'.repeat(100), 'utf8')
    }

    const readdirSpy = t.mock.method(fs, 'readdirSync')
    const statSpy = t.mock.method(fs, 'statSync')

    const ledger = new ScriptOutputLedger({
      logDir,
      sessionId: 'pre-session',
      callId: 'call-new',
      maxSessionLogBytes: 64 * 1024,
    })

    for (let i = 0; i < 40; i += 1) {
      ledger.writeLogSection(`r${i}`, 'payload-body')
    }

    assert.equal(readdirSpy.mock.callCount(), 1, 'pre-existing dir should only be scanned once lazily')
    assert.equal(statSpy.mock.callCount(), 10, 'only the 10 pre-existing .log files should be statSync-ed once')
    assert.equal(ledger._sessionDirBytes, 1000 + ledger.activeLogBytes)

    t.mock.restoreAll()
    for (let i = 0; i < 10; i += 1) {
      assert.equal(fs.existsSync(join(sessionDir, `old-${i}.log`)), true)
    }
    ledger.close()
  })

  it('evicts oldest-mtime logs identically once crossing budget, protects active log, and handles direct reserveBytes', (t) => {
    const logDir = fs.mkdtempSync(join(tmpdir(), 'dsb-cm-out-evict-'))
    t.after(() => { try { fs.rmSync(logDir, { recursive: true, force: true }) } catch {} })

    const sessionDir = join(logDir, 'evict-session')
    fs.mkdirSync(sessionDir, { recursive: true })

    const oldest = join(sessionDir, 'oldest.log')
    const middle = join(sessionDir, 'middle.log')
    const newest = join(sessionDir, 'newest.log')
    fs.writeFileSync(oldest, 'a'.repeat(800), 'utf8')
    fs.writeFileSync(middle, 'b'.repeat(800), 'utf8')
    fs.writeFileSync(newest, 'c'.repeat(800), 'utf8')
    fs.utimesSync(oldest, new Date(1000), new Date(1000))
    fs.utimesSync(middle, new Date(2000), new Date(2000))
    fs.utimesSync(newest, new Date(3000), new Date(3000))

    const readdirSpy = t.mock.method(fs, 'readdirSync')
    const ledger = new ScriptOutputLedger({
      logDir,
      sessionId: 'evict-session',
      callId: 'active',
      maxSessionLogBytes: 2600,
    })

    // First write stays under 2600 (2400 + ~100 <= 2600): 1 lazy scan, no eviction.
    ledger.writeLogSection('r1', 'd'.repeat(80))
    assert.equal(readdirSpy.mock.callCount(), 1)
    assert.equal(fs.existsSync(oldest), true)
    assert.equal(fs.existsSync(middle), true)
    assert.equal(fs.existsSync(newest), true)

    // Second write pushes total over 2600 (~2500 + ~420 > 2600): triggers eviction of oldest.log.
    ledger.writeLogSection('r2', 'e'.repeat(400))
    assert.equal(readdirSpy.mock.callCount(), 2)
    assert.equal(fs.existsSync(oldest), false, 'oldest.log must be evicted first')
    assert.equal(fs.existsSync(middle), true)
    assert.equal(fs.existsSync(newest), true)
    assert.equal(fs.existsSync(ledger.logPath), true)

    // Third write fits under 2600 (~2100 + ~120 <= 2600): zero extra scans.
    ledger.writeLogSection('r3', 'f'.repeat(100))
    assert.equal(readdirSpy.mock.callCount(), 2)

    // Fourth write crosses 2600 again -> evicts middle.log while keeping newest.log and active.log.
    ledger.writeLogSection('r4', 'g'.repeat(500))
    assert.equal(readdirSpy.mock.callCount(), 3)
    assert.equal(fs.existsSync(middle), false, 'middle.log must be evicted second')
    assert.equal(fs.existsSync(newest), true)
    assert.equal(fs.existsSync(ledger.logPath), true)

    // Direct evictSessionLogs(reserveBytes) evicts newest.log, protects active log, and syncs _sessionDirBytes.
    ledger.evictSessionLogs(1500)
    assert.equal(fs.existsSync(newest), false, 'newest.log must be evicted when reserveBytes lowers targetLimit')
    assert.equal(fs.existsSync(ledger.logPath), true, 'active log must remain protected while ledger is open')
    assert.equal(ledger._sessionDirBytes, ledger.activeLogBytes)

    t.mock.restoreAll()
    assert.equal(fs.statSync(ledger.logPath).size, ledger.activeLogBytes)
    ledger.close()
  })

  it('recovers cleanly if sessionLogDir is deleted externally mid-run', (t) => {
    const logDir = fs.mkdtempSync(join(tmpdir(), 'dsb-cm-out-enoent-'))
    t.after(() => { try { fs.rmSync(logDir, { recursive: true, force: true }) } catch {} })

    const ledger = new ScriptOutputLedger({
      logDir,
      sessionId: 'vanished',
      callId: 'c1',
      maxSessionLogBytes: 8192,
    })
    ledger.writeLogSection('r1', 'first')
    assert.equal(fs.existsSync(ledger.logPath), true)

    fs.rmSync(ledger.sessionLogDir, { recursive: true, force: true })
    ledger.writeLogSection('r2', 'after-removal')
    assert.equal(fs.existsSync(ledger.logPath), true)
    assert.equal(fs.statSync(ledger.logPath).size, ledger.activeLogBytes)
    assert.equal(ledger._sessionDirBytes, ledger.activeLogBytes)
    ledger.close()
  })

  it('skips directory scan on close() when no logs were written', (t) => {
    const logDir = fs.mkdtempSync(join(tmpdir(), 'dsb-cm-out-nolog-'))
    t.after(() => { try { fs.rmSync(logDir, { recursive: true, force: true }) } catch {} })

    const readdirSpy = t.mock.method(fs, 'readdirSync')
    const ledger = new ScriptOutputLedger({
      logDir,
      sessionId: 'empty-session',
      callId: 'c1',
      maxSessionLogBytes: 8192,
    })
    ledger.admitText({ value: 'small inline text' })
    ledger.close()
    assert.equal(readdirSpy.mock.callCount(), 0, 'close() must not scan dir when ledger wrote no log')
    assert.equal(ScriptOutputLedger._trackedSessionDirCount, 0, 'no-log ledger must not leak shared dir state')
  })

  it('protects ALL open ledgers activePaths during concurrent eviction, evicts closed older logs immediately, evicts newly closed log on close(), and cleans up map entries', (t) => {
    const logDir = fs.mkdtempSync(join(tmpdir(), 'dsb-cm-out-overlap-'))
    t.after(() => { try { fs.rmSync(logDir, { recursive: true, force: true }) } catch {} })

    // Seed a closed older log C in the same sessionLogDir before A and B open.
    const sessionDir = join(logDir, 'overlap-session')
    fs.mkdirSync(sessionDir, { recursive: true })
    const closedLogC = join(sessionDir, 'closed-old.log')
    fs.writeFileSync(closedLogC, 'z'.repeat(300), 'utf8')
    fs.utimesSync(closedLogC, new Date(500), new Date(500))

    const cap = 1000
    const ledgerA = new ScriptOutputLedger({
      logDir,
      sessionId: 'overlap-session',
      callId: 'script-a',
      maxSessionLogBytes: cap,
    })
    const ledgerB = new ScriptOutputLedger({
      logDir,
      sessionId: 'overlap-session',
      callId: 'script-b',
      maxSessionLogBytes: cap,
    })
    t.after(() => {
      ledgerA.close()
      ledgerB.close()
    })

    const readdirSpy = t.mock.method(fs, 'readdirSync')

    // 1. Script A starts its log (~300 B). Pre-existing dir -> 1 lazy scan; C + A (~600 B <= 1000 B).
    ledgerA.writeLogSection('a1', 'a'.repeat(280))
    const aFirstBytes = ledgerA.activeLogBytes
    assert.ok(aFirstBytes > 280 && aFirstBytes < 350)
    assert.equal(readdirSpy.mock.callCount(), 1)
    assert.equal(ScriptOutputLedger._trackedSessionDirCount, 1)
    assert.equal(fs.existsSync(closedLogC), true)

    // 2. Script B writes ~480 B: C + A + B (~1080 B > 1000 B) -> triggers immediate eviction!
    // Shared state already tracks the directory -> zero extra scan before the crossing eviction.
    // Closed older log C MUST be evicted immediately, while BOTH open logs A and B stay intact!
    ledgerB.writeLogSection('b1', 'b'.repeat(460))
    const bFirstBytes = ledgerB.activeLogBytes
    assert.ok(bFirstBytes > 460 && bFirstBytes < 540)
    assert.equal(readdirSpy.mock.callCount(), 2, 'crossing write must immediately trigger eviction')
    assert.equal(fs.existsSync(closedLogC), false, 'closed older log C must be evicted immediately when A+B cross cap')
    assert.equal(fs.existsSync(ledgerA.logPath), true, 'open sibling log A must remain protected')
    assert.equal(fs.existsSync(ledgerB.logPath), true, 'open active log B must remain protected')
    assert.equal(ledgerA._sessionDirBytes, aFirstBytes + bFirstBytes)
    assert.equal(ledgerB._sessionDirBytes, aFirstBytes + bFirstBytes)

    // Pin B's mtime strictly older than A's upcoming write so peer eviction WOULD have targeted B
    // if activePaths protection were missing.
    fs.utimesSync(ledgerB.logPath, new Date(1000), new Date(1000))

    // 3. Script A grows its log so A + B ALONE cross cap (~1150 B > 1000 B):
    // BOTH A and B are open in state.activePaths -> NEITHER is unlinked and NEITHER loses earlier output!
    ledgerA.writeLogSection('a2', 'c'.repeat(350))
    assert.equal(fs.existsSync(ledgerA.logPath), true, 'open log A must stay intact')
    assert.equal(fs.existsSync(ledgerB.logPath), true, 'open sibling log B must NOT be unlinked while still open')
    assert.equal(ledgerA._sessionDirBytes, ledgerA.activeLogBytes + ledgerB.activeLogBytes)
    assert.equal(ledgerB._sessionDirBytes, ledgerA.activeLogBytes + ledgerB.activeLogBytes)

    // Script B appends a final section -> B retains BOTH b1 and b2 (zero lost earlier output!).
    ledgerB.writeLogSection('b2', 'tail-from-b')
    const bContent = fs.readFileSync(ledgerB.logPath, 'utf8')
    assert.match(bContent, /## b1/, 'open sibling B must retain its earlier output b1')
    assert.match(bContent, /tail-from-b/, 'open sibling B must retain its later output b2')
    const aContent = fs.readFileSync(ledgerA.logPath, 'utf8')
    assert.match(aContent, /## a1/, 'open sibling A must retain its earlier output a1')
    assert.match(aContent, /## a2/, 'open sibling A must retain its later output a2')
    assert.ok(ledgerA.activeLogBytes + ledgerB.activeLogBytes > cap)

    // 4. Script B calls close(): B is removed from activePaths FIRST and evicted promptly since A+B > cap,
    // while still-open Script A stays completely protected and intact!
    ledgerB.close()
    assert.equal(fs.existsSync(ledgerB.logPath), false, 'newly closed B.log must be evicted promptly when over cap')
    assert.equal(fs.existsSync(ledgerA.logPath), true, 'still-open A.log must remain protected when B closes')
    assert.equal(fs.readFileSync(ledgerA.logPath, 'utf8'), aContent, 'still-open A.log content must remain completely intact')
    assert.equal(ledgerA._sessionDirBytes, ledgerA.activeLogBytes)
    assert.equal(ScriptOutputLedger._trackedSessionDirCount, 1, 'shared dir state remains active while ledger A is open')

    // 5. Closing the last active ledger A keeps A.log (under cap) and deletes the shared map entry.
    ledgerA.close()
    assert.equal(fs.existsSync(ledgerA.logPath), true, 'A.log is under cap and must remain readable after close')
    assert.equal(ScriptOutputLedger._trackedSessionDirCount, 0, 'shared dir map entry must be deleted when activeCount reaches 0')
    assert.equal(ledgerA._sessionDirBytes, ledgerA.activeLogBytes)

    // 6. External directory deletion mid-run across two concurrent ledgers reconciles both cleanly.
    const ledgerC = new ScriptOutputLedger({ logDir, sessionId: 'overlap-enoent', callId: 'c1', maxSessionLogBytes: 4096 })
    const ledgerD = new ScriptOutputLedger({ logDir, sessionId: 'overlap-enoent', callId: 'c2', maxSessionLogBytes: 4096 })
    ledgerC.writeLogSection('r1', 'alpha')
    ledgerD.writeLogSection('r1', 'beta')
    fs.rmSync(ledgerC.sessionLogDir, { recursive: true, force: true })
    ledgerC.writeLogSection('r2', 'after-wipe-c')
    ledgerD.writeLogSection('r2', 'after-wipe-d')
    assert.equal(ledgerC.activeLogBytes, fs.statSync(ledgerC.logPath).size)
    assert.equal(ledgerD.activeLogBytes, fs.statSync(ledgerD.logPath).size)
    assert.equal(ledgerC._sessionDirBytes, ledgerC.activeLogBytes + ledgerD.activeLogBytes)
    ledgerC.close()
    ledgerD.close()
    assert.equal(ScriptOutputLedger._trackedSessionDirCount, 0)

    // 7. No-log ledger closing when shared state exceeds its cap evicts closed logs while protecting
    // still-open sibling active logs and keeping sibling activeCount intact.
    const noLogDir = join(logDir, 'overlap-nolog')
    fs.mkdirSync(noLogDir, { recursive: true })
    const closedNoLog = join(noLogDir, 'closed-prior.log')
    fs.writeFileSync(closedNoLog, 'q'.repeat(300), 'utf8')
    fs.utimesSync(closedNoLog, new Date(1000), new Date(1000))
    const ledgerE = new ScriptOutputLedger({ logDir, sessionId: 'overlap-nolog', callId: 'e1', maxSessionLogBytes: 2000 })
    const ledgerF = new ScriptOutputLedger({ logDir, sessionId: 'overlap-nolog', callId: 'e2', maxSessionLogBytes: 200 })
    ledgerE.writeLogSection('r1', 'x'.repeat(500))
    assert.equal(ScriptOutputLedger._trackedSessionDirCount, 1)
    ledgerF.close()
    assert.equal(fs.existsSync(closedNoLog), false, 'no-log ledger close() must evict closed logs when shared bytes exceed its cap')
    assert.equal(fs.existsSync(ledgerE.logPath), true, 'no-log ledger close() must NEVER unlink still-open sibling log E')
    assert.equal(ScriptOutputLedger._trackedSessionDirCount, 1, 'closing unbound no-log ledger must not decrement active sibling count')
    ledgerE.close()
    assert.equal(ScriptOutputLedger._trackedSessionDirCount, 0)
  })

  it('shares per-file activeLogBytes across concurrent ledgers targeting the same sessionId and callId without overshooting maxSessionLogBytes', (t) => {
    const logDir = fs.mkdtempSync(join(tmpdir(), 'dsb-cm-out-samecall-'))
    t.after(() => { try { fs.rmSync(logDir, { recursive: true, force: true }) } catch {} })

    const cap = 1000
    const ledger1 = new ScriptOutputLedger({
      logDir,
      sessionId: 'shared-call-session',
      callId: 'call-same',
      maxSessionLogBytes: cap,
    })
    const ledger2 = new ScriptOutputLedger({
      logDir,
      sessionId: 'shared-call-session',
      callId: 'call-same',
      maxSessionLogBytes: cap,
    })
    t.after(() => {
      ledger1.close()
      ledger2.close()
    })

    // 1. ledger1 writes ~520 B; ledger2 immediately sees the exact shared file size.
    ledger1.writeLogSection('s1', 'a'.repeat(500))
    const sizeAfter1 = fs.statSync(ledger1.logPath).size
    assert.ok(sizeAfter1 > 500 && sizeAfter1 < 560)
    assert.equal(ledger1.activeLogBytes, sizeAfter1)
    assert.equal(ledger2.activeLogBytes, sizeAfter1)

    // 2. ledger2 tries to write ~520 B (520 + 520 > 1000): must cap instead of overshooting!
    ledger2.writeLogSection('s2', 'b'.repeat(500))
    const sizeAfter2 = fs.statSync(ledger1.logPath).size
    assert.ok(sizeAfter2 <= cap, `shared log file must not overshoot maxSessionLogBytes (${sizeAfter2} > ${cap})`)
    assert.equal(ledger2.activeLogCapped, true)
    assert.equal(ledger1.activeLogBytes, sizeAfter2)
    assert.equal(ledger2.activeLogBytes, sizeAfter2)

    // 3. ledger1 sees ledger2's notice bytes and also refuses an overflowing write.
    ledger1.writeLogSection('s3', 'c'.repeat(500))
    const sizeAfter3 = fs.statSync(ledger1.logPath).size
    assert.ok(sizeAfter3 <= cap, `subsequent write from ledger1 must not overshoot (${sizeAfter3} > ${cap})`)
    assert.equal(ledger1.activeLogCapped, true)
    assert.equal(ledger1.activeLogBytes, sizeAfter3)
    assert.equal(ledger2.activeLogBytes, sizeAfter3)

    // Closing ledger1 keeps the shared file protected while ledger2 is still open.
    ledger1.close()
    assert.equal(fs.existsSync(ledger2.logPath), true)
    assert.equal(ScriptOutputLedger._trackedSessionDirCount, 1)
    ledger2.close()
    assert.equal(ScriptOutputLedger._trackedSessionDirCount, 0)

    // 4. Pre-existing log for call-existing when a sibling ledger already initialized shared dir state.
    const preDir = join(logDir, 'pre-shared-session')
    fs.mkdirSync(preDir, { recursive: true })
    const existingPath = join(preDir, 'call-existing.log')
    fs.writeFileSync(existingPath, 'z'.repeat(650), 'utf8')

    const sibling = new ScriptOutputLedger({
      logDir,
      sessionId: 'pre-shared-session',
      callId: 'call-sibling',
      maxSessionLogBytes: cap,
    })
    const existing = new ScriptOutputLedger({
      logDir,
      sessionId: 'pre-shared-session',
      callId: 'call-existing',
      maxSessionLogBytes: cap,
    })
    t.after(() => {
      sibling.close()
      existing.close()
    })

    // Sibling initializes shared dir state via lazy scan, populating fileBytes for call-existing.log.
    sibling.writeLogSection('sib', 'x'.repeat(100))
    assert.equal(existing.activeLogBytes, 650)

    // Existing ledger attempts to append 500 B (650 + 500 > 1000): must cap without overshooting.
    existing.writeLogSection('ex', 'y'.repeat(500))
    const existingFinalSize = fs.statSync(existingPath).size
    assert.ok(existingFinalSize <= cap, `pre-existing log must not overshoot (${existingFinalSize} > ${cap})`)
    assert.equal(existing.activeLogCapped, true)
    assert.equal(existing.activeLogBytes, existingFinalSize)

    sibling.close()
    existing.close()
    assert.equal(ScriptOutputLedger._trackedSessionDirCount, 0)
  })

  it('normalizes sessionDirStates, fileBytes, and activePaths keys to lowercase on case-insensitive platforms (darwin/win32)', (t) => {
    const logDir = fs.mkdtempSync(join(tmpdir(), 'dsb-cm-out-case-'))
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
    t.after(() => {
      if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform)
      try { fs.rmSync(logDir, { recursive: true, force: true }) } catch {}
    })

    for (const platform of ['darwin', 'win32']) {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true })

      // 1. Concurrent ledgers whose sessionId/callId differ only in ASCII case share keys and accounting.
      const ledgerUpper = new ScriptOutputLedger({
        logDir,
        sessionId: `SessCase-${platform}`,
        callId: 'CallAlpha',
        maxSessionLogBytes: 2048,
      })
      const ledgerLower = new ScriptOutputLedger({
        logDir,
        sessionId: `sesscase-${platform}`,
        callId: 'callalpha',
        maxSessionLogBytes: 2048,
      })
      try {
        assert.equal(ledgerUpper._sessionDirKey, ledgerLower._sessionDirKey, `${platform}: _sessionDirKey must fold ASCII case`)
        assert.equal(ledgerUpper._logPathKey, ledgerLower._logPathKey, `${platform}: _logPathKey must fold ASCII case`)
        ledgerUpper.writeLogSection('u1', 'a'.repeat(160))
        assert.equal(ScriptOutputLedger._trackedSessionDirCount, 1)
        assert.equal(ledgerLower.activeLogBytes, ledgerUpper.activeLogBytes, `${platform}: fileBytes must be shared across ASCII case variants`)
        assert.equal(ledgerLower._sessionDirBytes, ledgerUpper._sessionDirBytes, `${platform}: sessionDirStates bytes must be shared`)
      } finally {
        ledgerUpper.close()
        ledgerLower.close()
      }
      assert.equal(ScriptOutputLedger._trackedSessionDirCount, 0)

      // 2. Mixed-case .log filenames on disk in the same directory share _scanSessionDirBytes fileBytes
      //    and evictSessionLogs activePaths protection regardless of ASCII case.
      const mixedSession = `mixed-case-${platform}`
      const mixedDir = join(logDir, mixedSession)
      fs.mkdirSync(mixedDir, { recursive: true })
      const prePath = join(mixedDir, 'MixedActive.log')
      fs.writeFileSync(prePath, 'p'.repeat(500), 'utf8')
      fs.utimesSync(prePath, new Date(1000), new Date(1000))

      const ledgerLowerCase = new ScriptOutputLedger({
        logDir,
        sessionId: mixedSession,
        callId: 'mixedactive',
        maxSessionLogBytes: 900,
      })
      const ledgerWriter = new ScriptOutputLedger({
        logDir,
        sessionId: mixedSession,
        callId: 'WriterMixed',
        maxSessionLogBytes: 900,
      })
      try {
        // Lazy scan by ledgerWriter must index MixedActive.log under lowercase fullPathKey.
        ledgerWriter.writeLogSection('w1', 'w'.repeat(200))
        assert.equal(ledgerLowerCase.activeLogBytes, 500, `${platform}: _scanSessionDirBytes must normalize fullPathKey`)

        // Register ledgerLowerCase in state.activePaths before crossing the cap.
        ledgerLowerCase.evictSessionLogs(0)
        ledgerWriter.writeLogSection('w2', 'x'.repeat(350))
        assert.equal(fs.existsSync(prePath), true, `${platform}: evictSessionLogs must protect MixedActive.log via normalized activePaths`)
        assert.equal(fs.existsSync(ledgerWriter.logPath), true, `${platform}: evictSessionLogs must protect WriterMixed.log`)

        // Closing ledgerLowerCase releases activePaths protection and promptly evicts MixedActive.log.
        ledgerLowerCase.close()
        assert.equal(fs.existsSync(prePath), false, `${platform}: closed MixedActive.log must be evicted once unprotected`)
        assert.equal(fs.existsSync(ledgerWriter.logPath), true, `${platform}: still-open WriterMixed.log must remain protected`)
      } finally {
        ledgerLowerCase.close()
        ledgerWriter.close()
      }
      assert.equal(ScriptOutputLedger._trackedSessionDirCount, 0)
    }

    // 3. Case-sensitive platforms (linux) preserve distinct keys for differing ASCII case.
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    const linuxUpper = new ScriptOutputLedger({ logDir, sessionId: 'LinCase', callId: 'CallX' })
    const linuxLower = new ScriptOutputLedger({ logDir, sessionId: 'lincase', callId: 'callx' })
    assert.notEqual(linuxUpper._sessionDirKey, linuxLower._sessionDirKey)
    assert.notEqual(linuxUpper._logPathKey, linuxLower._logPathKey)
    linuxUpper.close()
    linuxLower.close()
  })

  it('resets state.bytes to null when evictSessionLogs runs on a missing dir so externally recreated pre-existing logs are rescanned', (t) => {
    const logDir = fs.mkdtempSync(join(tmpdir(), 'dsb-cm-out-missing-'))
    t.after(() => { try { fs.rmSync(logDir, { recursive: true, force: true }) } catch {} })

    const ledger = new ScriptOutputLedger({
      logDir,
      sessionId: 'missing-then-seeded',
      callId: 'c1',
      maxSessionLogBytes: 900,
    })
    t.after(() => ledger.close())

    // 1. evictSessionLogs(0) on a non-existent dir must reset bytes to null (not 0) so the next write
    //    rescans if the directory is recreated externally with pre-existing .log files.
    ledger.evictSessionLogs(0)
    assert.equal(ledger._sessionDirEnsured, false)
    assert.equal(ledger._sessionDirBytes, null)

    // 2. Externally create the directory and seed a pre-existing .log file before the first write.
    fs.mkdirSync(ledger.sessionLogDir, { recursive: true })
    const prePath = join(ledger.sessionLogDir, 'preexisting.log')
    fs.writeFileSync(prePath, 'z'.repeat(700), 'utf8')
    fs.utimesSync(prePath, new Date(1000), new Date(1000))

    // 3. writeLogSection sees mkdirSync return undefined + state.bytes === null -> rescans and accounts for preexisting.log.
    ledger.writeLogSection('r1', 'a'.repeat(100))
    assert.equal(ledger._sessionDirBytes, 700 + ledger.activeLogBytes)
    assert.equal(fs.existsSync(prePath), true)

    // 4. Next write pushes total past 900 B and immediately evicts preexisting.log.
    ledger.writeLogSection('r2', 'b'.repeat(200))
    assert.equal(fs.existsSync(prePath), false, 'pre-existing log in externally created dir must be evicted once over cap')
    assert.equal(ledger._sessionDirBytes, ledger.activeLogBytes)
    ledger.close()
    assert.equal(ScriptOutputLedger._trackedSessionDirCount, 0)

    // 5. Fast path preserved: if dir is NOT externally recreated, mkdirSync creates it and skips readdirSync.
    const readdirSpy = t.mock.method(fs, 'readdirSync')
    const fastLedger = new ScriptOutputLedger({
      logDir,
      sessionId: 'missing-then-fresh',
      callId: 'c1',
      maxSessionLogBytes: 4096,
    })
    fastLedger.evictSessionLogs(0)
    assert.equal(fastLedger._sessionDirBytes, null)
    fastLedger.writeLogSection('r1', 'fresh-write')
    assert.equal(readdirSpy.mock.callCount(), 0, 'freshly created dir after missing evictSessionLogs must still skip scan')
    assert.equal(fastLedger._sessionDirBytes, fastLedger.activeLogBytes)
    fastLedger.close()
    assert.equal(ScriptOutputLedger._trackedSessionDirCount, 0)
  })
})

describe('code-mode perf regressions: single-pass buildToolDocsMap & memoized catalog', () => {
  function makeLargeToolList() {
    const tools = [
      {
        name: 'read',
        description: 'Read UTF-8 text from a file.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Path to file' },
            offset: { type: 'integer', description: 'Start line' },
          },
          required: ['path'],
        },
      },
      {
        name: 'apply_patch',
        description: 'Apply a unified patch.',
        parameters: {
          type: 'object',
          properties: { input: { type: 'string', description: 'Patch text' } },
          required: ['input'],
        },
      },
      {
        name: 'mcp',
        description: 'Custom plugin tool literally named mcp.',
        parameters: { type: 'object', properties: { q: { type: 'string' } } },
      },
      {
        name: 'browser',
        description: 'Custom tool sharing a namespace identifier.',
        parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
      },
      {
        name: 'browser_click',
        description: 'Click an element.',
        parameters: { type: 'object', properties: { selector: { type: 'string' } }, required: ['selector'] },
      },
      // Collision-renamed MCP bindings: both sanitize to mcp.a_b.x -> x and x_2.
      {
        name: 'mcp__a-b__x',
        description: 'First colliding MCP tool.',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      },
      {
        name: 'mcp__a_b__x',
        description: 'Second colliding MCP tool.',
        parameters: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
      },
    ]

    for (let i = 0; i < 120; i += 1) {
      const server = i % 4 === 0 ? 'github' : i % 4 === 1 ? 'linear' : i % 4 === 2 ? 'notion' : 'slack'
      tools.push({
        name: `mcp__${server}__op_${String(i).padStart(3, '0')}`,
        description: `Execute operation ${i} against ${server} with pagination and filtering.`,
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: `Identifier for op ${i}` },
            mode: { type: 'string', enum: ['fast', 'full'], description: 'Execution mode' },
          },
          required: ['id'],
        },
      })
    }
    return tools
  }

  it('buildToolDocsMap produces byte-identical output to per-tool describeToolCatalog across 120+ tools, compact options, outputSchema, and collisions', () => {
    const tools = makeLargeToolList()
    tools.push({
      name: 'mcp__analytics__report',
      description: 'Generate an analytics report.',
      parameters: { type: 'object', properties: { range: { type: 'string' } } },
      outputSchema: {
        type: 'object',
        properties: {
          rows: { type: 'number' },
          status: { type: 'string' },
        },
        required: ['rows'],
      },
    })
    const catalog = buildToolCatalog(tools)
    const fastDocs = buildToolDocsMap(catalog)

    assert.equal(Object.getPrototypeOf(fastDocs), null)
    assert.equal(Object.keys(fastDocs).length, catalog.length)
    for (const entry of catalog) {
      const expected = describeToolCatalog(catalog, entry.name)
      assert.equal(fastDocs[entry.name], expected, `mismatch for ${entry.name}`)
    }

    const compactOpts = {
      includeFingerprint: false,
      compact: true,
      maxDescChars: 360,
      maxParamDescChars: 160,
    }
    const compactFastDocs = buildToolDocsMap(catalog, compactOpts)
    for (const entry of catalog) {
      const expected = describeToolCatalog(catalog, entry.name, compactOpts)
      assert.equal(compactFastDocs[entry.name], expected, `compact mismatch for ${entry.name}`)
    }
    assert.match(compactFastDocs.mcp__analytics__report, /rows: number/)

    // Degenerate cases: name matching another tool's dotPath, bare-vs-mcp. dotPath overlap,
    // case-only tool name variants, mcp.mcp.foo guard, and leading/trailing whitespace.
    const crossCatalog = buildToolCatalog([
      { name: 'mcp__alpha__run', description: 'MCP alpha run', parameters: { type: 'object', properties: { a: { type: 'string' } } } },
      { name: 'mcp.alpha.run', description: 'Literal dotted tool', parameters: { type: 'object', properties: { b: { type: 'number' } } } },
      { name: 'alpha.run', description: 'Bare dotted tool matching stripped mcp.alpha.run', parameters: { type: 'object', properties: { c: { type: 'boolean' } } } },
      { name: 'CaseTool', description: 'Upper case variant', parameters: { type: 'object', properties: {} } },
      { name: 'casetool', description: 'Lower case variant', parameters: { type: 'object', properties: {} } },
      { name: 'mcp__mcp__foo', description: 'Nested mcp server tool', parameters: { type: 'object', properties: {} } },
      { name: 'mcp.foo', description: 'Literal mcp.foo tool', parameters: { type: 'object', properties: {} } },
      { name: ' spaced_tool ', description: 'Whitespace padded tool', parameters: { type: 'object', properties: {} } },
    ])
    const crossDocs = buildToolDocsMap(crossCatalog)
    const crossCompactDocs = buildToolDocsMap(crossCatalog, compactOpts)
    for (const entry of crossCatalog) {
      assert.equal(crossDocs[entry.name], describeToolCatalog(crossCatalog, entry.name))
      assert.equal(crossCompactDocs[entry.name], describeToolCatalog(crossCatalog, entry.name, compactOpts))
    }
  })

  it('fingerprintToolCatalog is order-independent, invalidates on any schema/outputSchema change, and handles circular inputs safely', () => {
    const base = makeLargeToolList().slice(0, 12)
    const fp1 = fingerprintToolCatalog(base, 'layered')
    const fpReversed = fingerprintToolCatalog(base.slice().reverse(), 'layered')
    assert.equal(fp1, fpReversed, 'fingerprint must be independent of tool array order')

    const fpDifferentMode = fingerprintToolCatalog(base, 'hybrid')
    assert.notEqual(fp1, fpDifferentMode)

    const descChanged = base.map((tool, idx) => (idx === 0 ? { ...tool, description: `${tool.description} (v2)` } : tool))
    assert.notEqual(fp1, fingerprintToolCatalog(descChanged, 'layered'))

    const paramChanged = base.map((tool, idx) => (
      idx === 0
        ? { ...tool, parameters: { ...tool.parameters, required: ['path', 'offset'] } }
        : tool
    ))
    assert.notEqual(fp1, fingerprintToolCatalog(paramChanged, 'layered'))

    const outSchemaChanged = base.map((tool, idx) => (
      idx === 0
        ? { ...tool, outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } } }
        : tool
    ))
    assert.notEqual(fp1, fingerprintToolCatalog(outSchemaChanged, 'layered'))

    const outNestedChanged = base.map((tool, idx) => (
      idx === 0
        ? { ...tool, output: { schema: { type: 'object', properties: { ok: { type: 'boolean' } } } } }
        : tool
    ))
    assert.equal(
      fingerprintToolCatalog(outSchemaChanged, 'layered'),
      fingerprintToolCatalog(outNestedChanged, 'layered'),
      'outputSchema and output.schema must fingerprint identically',
    )

    const added = [...base, { name: 'mcp__extra__ping', description: 'Ping', parameters: { type: 'object', properties: {} } }]
    assert.notEqual(fp1, fingerprintToolCatalog(added, 'layered'))

    const sourceChanged = base.map((tool, idx) => (idx === 0 ? { ...tool, plugin: true } : tool))
    assert.notEqual(fp1, fingerprintToolCatalog(sourceChanged, 'hybrid'))

    const circular = { type: 'object' }
    circular.self = circular
    assert.equal(fingerprintToolCatalog([{ name: 'bad', parameters: circular }], 'layered'), null)
  })

  it('CodeModeRegistry memoizes catalog/allTools/toolDocs across identical runs, invalidates on schema changes, and bounds LRU', async (t) => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'dsb-cm-memo-'))
    const root = new Context()
    await mountAgentLoopTestDependencies(root)
    await provideWorkingDirectoryFixture(root, { cwd: dir })
    t.after(async () => {
      await root.fiber?.dispose?.()
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
    })

    const capturedRuns = []
    const stubPool = {
      run(opts) {
        capturedRuns.push(opts)
        return {
          started: Promise.resolve(),
          result: Promise.resolve({ status: 'completed', returnValue: 'ok', storeOps: [], inFlightCount: 0 }),
        }
      },
      dispose() {},
    }

    const session = {
      id: 'sess-memo',
      header: { cwd: dir },
      events: [],
      append(type, data) { const ev = { seq: this.events.length, type, data }; this.events.push(ev); return ev },
      get seq() { return this.events.length },
      eventAt(seq) { return this.events[seq] },
      snapshotEvents(a = 0, b = this.events.length) { return this.events.slice(a, b) },
    }
    const agent = { id: session.id, session }
    const scope = createScope(root, agent)
    agent.ctx = scope.ctx
    t.after(() => scope.dispose())

    let executor
    await scope.ctx.plugin({
      name: 'memo-test-code-mode',
      inject: codeMode.inject,
      apply(child) {
        executor = codeMode.apply(child, {
          maxResultChars: 8192,
          dryRunPreflight: false,
        }, { workerPool: stubPool, logDir: join(dir, 'logs') })
      },
    })

    const registerSchemas = (schemas) => {
      const disposers = schemas.map(schema => root.tools.register(defineTool({
        name: schema.name,
        description: schema.description,
        parameters: schema.parameters,
        output: { schema: schema.outputSchema ?? { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
        execute: async () => 'ok',
      })))
      return () => {
        for (const dispose of disposers) dispose()
      }
    }

    let disposeCurrentTools = registerSchemas([
      {
        name: 'mcp__demo__alpha',
        description: 'Alpha v1',
        parameters: { q: { type: 'string', required: true } },
      },
      {
        name: 'mcp__demo__beta',
        description: 'Beta v1',
        parameters: { n: { type: 'integer' } },
      },
    ])
    t.after(() => disposeCurrentTools?.())

    const runTool = async (id, name, args) => {
      const res = await executor.execute({
        agent,
        log: { turn: 1, step: 1 },
        signal: new AbortController().signal,
        calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }],
      })
      const entry = res?.results?.[0]?.result ?? res?.results?.[0]
      assert.equal(entry.isError, false)
      return entry
    }

    // tool_search primes catalog cache; run_code reuses the same catalog entry and populates allTools/toolDocs.
    await runTool('s1', 'tool_search', { query: 'alpha' })
    assert.equal(executor._toolCatalogCache.size, 1)

    await runTool('c1', 'run_code', { code: 'return 1' })
    await runTool('c2', 'run_code', { code: 'return 1' })
    assert.equal(capturedRuns.length, 2)
    assert.equal(capturedRuns[1].toolDocs, capturedRuns[0].toolDocs, 'identical schemas must reuse cached toolDocs')
    assert.equal(capturedRuns[1].searchTexts, capturedRuns[0].searchTexts, 'identical schemas must reuse cached searchTexts')
    assert.equal(capturedRuns[1].catalog, capturedRuns[0].catalog, 'identical schemas must reuse cached allTools')
    assert.equal(capturedRuns[1].bindings, capturedRuns[0].bindings, 'identical schemas must reuse cached workerBindings')
    assert.equal(executor._toolCatalogCache.size, 1)

    // Mutate tool schema description -> must invalidate immediately and emit updated docs.
    disposeCurrentTools()
    disposeCurrentTools = registerSchemas([
      {
        name: 'mcp__demo__alpha',
        description: 'Alpha v2 updated',
        parameters: { q: { type: 'string', required: true }, strict: { type: 'boolean' } },
        outputSchema: {
          type: 'object',
          properties: { count: { type: 'number', required: true } },
          additionalProperties: false,
        },
      },
      {
        name: 'mcp__demo__beta',
        description: 'Beta v1',
        parameters: { n: { type: 'integer' } },
      },
    ])
    await runTool('c3', 'run_code', { code: 'return 1' })
    assert.notEqual(capturedRuns[2].toolDocs, capturedRuns[0].toolDocs, 'schema update must invalidate cached toolDocs')
    assert.notEqual(capturedRuns[2].searchTexts, capturedRuns[0].searchTexts, 'schema update must invalidate cached searchTexts')
    assert.match(capturedRuns[2].toolDocs.mcp__demo__alpha, /Alpha v2 updated/)
    assert.match(capturedRuns[2].toolDocs.mcp__demo__alpha, /strict\?: boolean/)
    assert.match(capturedRuns[2].toolDocs.mcp__demo__alpha, /count: number/)
    assert.equal(executor._toolCatalogCache.size, 2)

    // Mutate ONLY output.schema (keeping name/description/parameters identical) -> must invalidate cache.
    disposeCurrentTools()
    disposeCurrentTools = registerSchemas([
      {
        name: 'mcp__demo__alpha',
        description: 'Alpha v2 updated',
        parameters: { q: { type: 'string', required: true }, strict: { type: 'boolean' } },
        outputSchema: {
          type: 'object',
          properties: { total: { type: 'string', required: true } },
          additionalProperties: false,
        },
      },
      {
        name: 'mcp__demo__beta',
        description: 'Beta v1',
        parameters: { n: { type: 'integer' } },
      },
    ])
    await runTool('c4', 'run_code', { code: 'return 1' })
    assert.notEqual(capturedRuns[3].toolDocs, capturedRuns[2].toolDocs, 'output.schema update alone must invalidate cached toolDocs')
    assert.match(capturedRuns[3].toolDocs.mcp__demo__alpha, /total: string/)
    assert.equal(executor._toolCatalogCache.size, 3)

    // Verify bounded LRU eviction (max 16 entries) across 20 distinct schema sets.
    for (let i = 0; i < 20; i += 1) {
      disposeCurrentTools()
      disposeCurrentTools = registerSchemas([{
        name: `mcp__demo__tool_${i}`,
        description: `Tool ${i}`,
        parameters: {},
      }])
      await runTool(`lru-${i}`, 'run_code', { code: 'return 1' })
    }
    assert.equal(executor._toolCatalogCache.size, 16, 'catalog cache must stay bounded at 16 LRU entries')

    executor.dispose()
    assert.equal(executor._toolCatalogCache.size, 0, 'dispose() must clear catalog cache')
  })
})

describe('code-mode perf regressions: ScriptWorkerPool multi-slot idle pool', () => {
  it('retains up to default maxIdle (2) workers after concurrent bursts, reuses LIFO without respawning, and disposes cleanly', async (t) => {
    assert.equal(DEFAULT_MAX_IDLE_WORKERS, 2)
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 500 })
    t.after(() => pool.dispose())
    assert.equal(pool._maxIdle, 2)

    // Helper: run `count` concurrent scripts that block on a barrier until all `count` workers are active simultaneously.
    const runConcurrentBurst = async (count) => {
      const releases = []
      let arrived = 0
      let capturedActivePids = null
      let capturedChildren = null

      const runs = Array.from({ length: count }, (_, idx) => pool.run({
        code: `return await tools.sync({ idx: ${idx} })`,
        bindings: [{ path: ['sync'], toolName: 'sync' }],
        onToolCall: async ({ input }) => {
          arrived += 1
          if (arrived < count) {
            await new Promise(resolve => releases.push(resolve))
          } else {
            capturedActivePids = new Set([...pool._active].map(w => w.child.pid))
            capturedChildren = [...pool._active].map(w => w.child)
            for (const release of releases) release()
          }
          return { ok: true, idx: input.idx }
        },
      }))

      const results = await Promise.all(runs.map(r => r.result))
      for (const res of results) assert.equal(res.status, 'completed')
      return { activePids: capturedActivePids, children: capturedChildren }
    }

    // Burst 1: 2 concurrent scripts -> both stay warm in idle pool (maxIdle = 2).
    const burst1 = await runConcurrentBurst(2)
    assert.equal(burst1.activePids.size, 2, 'burst 1 must run on 2 distinct concurrent workers')
    assert.equal(pool._active.size, 0)
    assert.equal(pool.idleCount, 2, 'both workers must be retained in idle pool')
    const idlePidsAfterBurst1 = new Set(pool._idlePool.map(slot => slot.worker.child.pid))
    assert.deepEqual(idlePidsAfterBurst1, burst1.activePids)
    assert.equal(pool._idle, pool._idlePool[1], '_idle compatibility getter must return newest LIFO slot')

    // Sequential run reuses the newest warm slot (LIFO) without disturbing the older warm slot.
    const topPidBeforeSeq = pool._idle.worker.child.pid
    const olderPidBeforeSeq = pool._idlePool[0].worker.child.pid
    const seqRes = await pool.run({ code: 'return 42' }).result
    assert.equal(seqRes.status, 'completed')
    assert.equal(seqRes.returnValue, 42)
    assert.equal(pool.idleCount, 2)
    assert.equal(pool._idle.worker.child.pid, topPidBeforeSeq, 'sequential run must reuse LIFO top worker')
    assert.equal(pool._idlePool[0].worker.child.pid, olderPidBeforeSeq, 'older warm slot remains untouched')

    // Burst 2: 2 concurrent scripts reuse the exact same 2 warm workers (zero cold spawns!).
    const burst2 = await runConcurrentBurst(2)
    assert.deepEqual(burst2.activePids, burst1.activePids, 'concurrent burst 2 must reuse both warm workers without respawning')
    assert.equal(pool.idleCount, 2)

    // Burst 3: 3 concurrent scripts -> pool stays bounded at maxIdle = 2 (excess 3rd worker killed).
    const burst3 = await runConcurrentBurst(3)
    assert.equal(burst3.activePids.size, 3)
    assert.equal(pool.idleCount, 2, 'idle pool must cap at maxIdle=2 and kill excess returning workers')
    const survivingChildren = pool._idlePool.map(slot => slot.worker.child)
    const killedChildren = burst3.children.filter(c => !survivingChildren.includes(c))
    assert.equal(killedChildren.length, 1)
    await waitForExit(killedChildren[0])

    // dispose() terminates ALL idle workers and clears timers cleanly.
    pool.dispose()
    assert.equal(pool.idleCount, 0)
    assert.equal(pool._idle, null)
    await Promise.all(survivingChildren.map(c => waitForExit(c)))
  })

  it('expires idle workers on idleTtlMs, handles external idle crash, and clamps maxIdle <= 0', async (t) => {
    const ttlPool = new ScriptWorkerPool({ idleTtlMs: 120, graceMs: 300, maxIdle: 2 })
    t.after(() => ttlPool.dispose())

    const releases = []
    let arrived = 0
    const runs = [0, 1].map(() => ttlPool.run({
      code: 'return await tools.wait({})',
      bindings: [{ path: ['wait'], toolName: 'wait' }],
      onToolCall: async () => {
        arrived += 1
        if (arrived < 2) await new Promise(resolve => releases.push(resolve))
        else for (const r of releases) r()
        return 'ok'
      },
    }))
    await Promise.all(runs.map(r => r.result))
    assert.equal(ttlPool.idleCount, 2)
    const ttlChildren = ttlPool._idlePool.map(slot => slot.worker.child)

    // Wait deterministically for per-slot idle timers to terminate both workers.
    await Promise.all(ttlChildren.map(c => waitForExit(c)))
    assert.equal(ttlPool.idleCount, 0, 'all idle workers must expire after idleTtlMs')
    assert.equal(ttlPool._idle, null)

    // External kill of top idle worker evicts that slot cleanly and falls back to the surviving warm worker.
    const crashPool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 300, maxIdle: 2 })
    t.after(() => crashPool.dispose())
    const crashReleases = []
    let crashArrived = 0
    const crashRuns = [0, 1].map(() => crashPool.run({
      code: 'return await tools.wait({})',
      bindings: [{ path: ['wait'], toolName: 'wait' }],
      onToolCall: async () => {
        crashArrived += 1
        if (crashArrived < 2) await new Promise(resolve => crashReleases.push(resolve))
        else for (const r of crashReleases) r()
        return 'ok'
      },
    }))
    await Promise.all(crashRuns.map(r => r.result))
    assert.equal(crashPool.idleCount, 2)
    const survivingPid = crashPool._idlePool[0].worker.child.pid
    const doomedChild = crashPool._idlePool[1].worker.child
    doomedChild.kill('SIGKILL')
    await waitForExit(doomedChild)
    assert.equal(crashPool.idleCount, 1, 'exited idle worker must be pruned automatically')
    assert.equal(crashPool._idle.worker.child.pid, survivingPid)

    const reused = await crashPool.run({ code: 'return "still-warm"' }).result
    assert.equal(reused.status, 'completed')
    assert.equal(reused.returnValue, 'still-warm')
    assert.equal(crashPool._idle.worker.child.pid, survivingPid, 'surviving warm worker must be reused after sibling exit')

    // maxIdle: 0 and negative values disable idle caching cleanly.
    const zeroPool = new ScriptWorkerPool({ maxIdle: 0 })
    t.after(() => zeroPool.dispose())
    assert.equal(zeroPool._maxIdle, 0)
    const zeroRes = await zeroPool.run({ code: 'return 7' }).result
    assert.equal(zeroRes.status, 'completed')
    assert.equal(zeroPool.idleCount, 0)
    assert.equal(zeroPool._idle, null)

    const negPool = new ScriptWorkerPool({ maxIdle: -3 })
    t.after(() => negPool.dispose())
    assert.equal(negPool._maxIdle, 0)
  })

  it('evicts the oldest head slot with shortest remaining TTL when _idlePool is full of healthy workers and keeps freshly finished worker at tail', async (t) => {
    const pool = new ScriptWorkerPool({ idleTtlMs: 1200, graceMs: 300, maxIdle: 2 })
    t.after(() => pool.dispose())

    const gates = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()]
    const allStarted = Promise.withResolvers()
    let arrived = 0

    const runs = [0, 1, 2].map(idx => pool.run({
      code: `return await tools.gate({ idx: ${idx} })`,
      bindings: [{ path: ['gate'], toolName: 'gate' }],
      onToolCall: async ({ input }) => {
        arrived += 1
        if (arrived === 3) allStarted.resolve()
        await gates[input.idx].promise
        return input.idx
      },
    }))

    await allStarted.promise
    assert.equal(pool._active.size, 3)

    // 1. Finish worker 0 first -> parked at index 0.
    gates[0].resolve()
    const r0 = await runs[0].result
    assert.equal(r0.status, 'completed')
    assert.equal(pool.idleCount, 1)
    const w0 = pool._idlePool[0].worker

    // 2. Finish worker 1 second -> parked at index 1.
    gates[1].resolve()
    const r1 = await runs[1].result
    assert.equal(r1.status, 'completed')
    assert.equal(pool.idleCount, 2)
    const w1 = pool._idlePool[1].worker
    assert.equal(pool._idlePool[0].worker, w0)

    // Let ~550ms elapse so w0 & w1 have meaningfully shorter remaining TTL than w2 will get.
    await new Promise(resolve => setTimeout(resolve, 550))

    // 3. Finish worker 2 last -> pool is full with healthy [w0, w1]; MUST evict oldest w0
    //    and park freshly finished w2 at the tail with a full fresh 1200ms TTL.
    gates[2].resolve()
    const r2 = await runs[2].result
    assert.equal(r2.status, 'completed')
    assert.equal(pool.idleCount, 2)
    const w2 = pool._idlePool[1].worker
    assert.notEqual(w2, w0)
    assert.notEqual(w2, w1)
    assert.equal(pool._idlePool[0].worker, w1, 'second-oldest worker w1 must shift to head')
    assert.equal(pool._idle.worker, w2, 'freshly finished worker w2 must be parked at tail')
    await waitForExit(w0.child)

    // 4. Wait deterministically for w1's older TTL to expire: w2's fresh TTL must still be alive!
    await waitForExit(w1.child)
    assert.equal(pool.idleCount, 1, 'w2 must remain warm after older w1 expires')
    assert.equal(pool._idle.worker, w2)

    // 5. Eventually w2 expires on its own full TTL.
    await waitForExit(w2.child)
    assert.equal(pool.idleCount, 0)
  })

  it('preserves independent per-worker discoveryDigest across pooled workers and hits reuseDiscovery for each catalog', async (t) => {
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 300, maxIdle: 2 })
    t.after(() => pool.dispose())

    const catA = [{ name: 'alpha_tool', path: 'alpha_tool', namespace: 'alpha', description: 'Alpha tool' }]
    const docsA = { alpha_tool: 'tools.alpha_tool(): Alpha tool' }
    const searchA = { alpha_tool: 'Alpha tool specialKeywordAlpha' }
    const directA = ['ask_user']
    const directNsA = { ask_user: 'core' }
    const catB = [{ name: 'beta_tool', path: 'beta_tool', namespace: 'beta', description: 'Beta tool' }]
    const docsB = { beta_tool: 'tools.beta_tool(): Beta tool' }
    const searchB = { beta_tool: 'Beta tool specialKeywordBeta' }
    const directB = ['delegate_work']
    const directNsB = { delegate_work: 'team' }
    const catC = [{ name: 'gamma_tool', path: 'gamma_tool', namespace: 'gamma', description: 'Gamma tool' }]
    const docsC = { gamma_tool: 'tools.gamma_tool(): Gamma tool' }

    // Spawn 2 concurrent workers with distinct discovery catalogs so both land in _idlePool.
    const releases = []
    let arrived = 0
    const specs = [
      { catalog: catA, toolDocs: docsA, searchTexts: searchA, directTools: directA, directToolNamespaces: directNsA },
      { catalog: catB, toolDocs: docsB, searchTexts: searchB, directTools: directB, directToolNamespaces: directNsB },
    ]
    const burst = specs.map((spec, idx) => pool.run({
      code: `await tools.sync({ idx: ${idx} }); return ALL_TOOLS.map(t => t.name)`,
      bindings: [{ path: ['sync'], toolName: 'sync' }],
      catalog: spec.catalog,
      toolDocs: spec.toolDocs,
      searchTexts: spec.searchTexts,
      directTools: spec.directTools,
      directToolNamespaces: spec.directToolNamespaces,
      onToolCall: async () => {
        arrived += 1
        if (arrived < 2) await new Promise(resolve => releases.push(resolve))
        else for (const r of releases) r()
        return 'ok'
      },
    }))
    const burstRes = await Promise.all(burst.map(r => r.result))
    assert.deepEqual(burstRes[0].returnValue, ['alpha_tool'])
    assert.deepEqual(burstRes[1].returnValue, ['beta_tool'])
    assert.equal(pool.idleCount, 2)

    const sentByPid = new Map()
    for (const slot of pool._idlePool) {
      const worker = slot.worker
      const pid = worker.child.pid
      const frames = []
      sentByPid.set(pid, frames)
      const origSend = worker.send.bind(worker)
      worker.send = (header, buffers) => {
        frames.push(header)
        return origSend(header, buffers)
      }
    }

    const digestOf = w => w.discoveryDigest
    const slotDigests = pool._idlePool.map(s => digestOf(s.worker))
    assert.notEqual(slotDigests[0], slotDigests[1], 'pooled workers must retain distinct per-worker discoveryDigest')

    // Sequential runs alternating catA and catB must each hit reuseDiscovery=true on their matching worker.
    const hitA = await pool.run({
      code: 'return { names: ALL_TOOLS.map(t => t.name), doc: describeTool("alpha_tool"), search: searchTools("specialKeywordAlpha").matches.map(m => m.name) }',
      bindings: [],
      catalog: catA,
      toolDocs: docsA,
      searchTexts: searchA,
      directTools: directA,
      directToolNamespaces: directNsA,
    }).result
    assert.equal(hitA.status, 'completed')
    assert.deepEqual(hitA.returnValue.names, ['alpha_tool'])
    assert.match(hitA.returnValue.doc, /Alpha tool/)
    assert.deepEqual(hitA.returnValue.search, ['alpha_tool'])

    const hitB = await pool.run({
      code: 'return { names: ALL_TOOLS.map(t => t.name), doc: describeTool("beta_tool"), search: searchTools("specialKeywordBeta").matches.map(m => m.name) }',
      bindings: [],
      catalog: catB,
      toolDocs: docsB,
      searchTexts: searchB,
      directTools: directB,
      directToolNamespaces: directNsB,
    }).result
    assert.equal(hitB.status, 'completed')
    assert.deepEqual(hitB.returnValue.names, ['beta_tool'])
    assert.match(hitB.returnValue.doc, /Beta tool/)
    assert.deepEqual(hitB.returnValue.search, ['beta_tool'])

    const dryA = await pool.runDryRun({
      code: 'return ALL_TOOLS.map(t => t.name)',
      bindings: [],
      catalog: catA,
      toolDocs: docsA,
      searchTexts: searchA,
      directTools: directA,
      directToolNamespaces: directNsA,
    })
    assert.equal(dryA.ok, true)

    const allSent = [...sentByPid.values()].flat()
    assert.equal(allSent.length, 3, 'all 3 runs must reuse existing pooled workers')
    for (const frame of allSent) {
      assert.equal(frame.reuseDiscovery, true, `expected reuseDiscovery=true on ${frame.type}`)
      assert.equal(frame.catalog, undefined)
      assert.equal(frame.toolDocs, undefined)
      assert.equal(frame.searchTexts, undefined)
      assert.equal(frame.directTools, undefined)
      assert.equal(frame.directToolNamespaces, undefined)
    }

    // Mutating only searchTexts/directTools on catA must invalidate digest and NOT reuse stale cache.
    const changedSearchA = { alpha_tool: 'Alpha tool mutatedSearchKeyword' }
    const missSearchA = await pool.run({
      code: 'return searchTools("mutatedSearchKeyword").matches.map(m => m.name)',
      bindings: [],
      catalog: catA,
      toolDocs: docsA,
      searchTexts: changedSearchA,
      directTools: directA,
      directToolNamespaces: directNsA,
    }).result
    assert.equal(missSearchA.status, 'completed')
    assert.deepEqual(missSearchA.returnValue, ['alpha_tool'])
    const framesAfterSearchChange = [...sentByPid.values()].flat()
    assert.equal(framesAfterSearchChange.length, 4)
    assert.equal(framesAfterSearchChange.filter(f => f.reuseDiscovery === undefined).length, 1, 'mutated searchTexts must bust reuseDiscovery')

    // Switching to an unseen catC must NOT reuse stale cache and must isolate catA/catB.
    const missC = await pool.run({
      code: 'return { names: ALL_TOOLS.map(t => t.name), oldA: describeTool("alpha_tool"), oldB: describeTool("beta_tool") }',
      bindings: [],
      catalog: catC,
      toolDocs: docsC,
    }).result
    assert.equal(missC.status, 'completed')
    assert.deepEqual(missC.returnValue.names, ['gamma_tool'])
    assert.match(missC.returnValue.oldA, /No tool documentation found/)
    assert.match(missC.returnValue.oldB, /No tool documentation found/)
    const latestFrames = [...sentByPid.values()].flat()
    assert.equal(latestFrames.length, 5)
    const missFrame = latestFrames.find(f => f.reuseDiscovery === undefined && Array.isArray(f.catalog) && f.catalog[0]?.name === 'gamma_tool')
    assert.ok(missFrame, 'unseen catalog must send fresh catalog/toolDocs without reuseDiscovery')
    assert.deepEqual(missFrame.catalog, catC)
  })
})
