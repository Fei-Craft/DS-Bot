import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { Context } from '@deepseek-ai/cordis'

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

const missingExecutorDeps = ['@deepseek-ai/dsh-tool-executor-native', '@deepseek-ai/schemastery'].filter(name => {
  try {
    import.meta.resolve(name)
    return false
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
    return true
  }
})
const skipExecutor = missingExecutorDeps.length > 0
  && `code-mode executor tests require DSH >= 0.2.2-rc.1; host lacks ${missingExecutorDeps.join(', ')}`
const { mountAgentLoopTestDependencies } = skipExecutor
  ? {}
  : await import('@deepseek-ai/dsh-agent-loop-testkit')
const { CodeModeExecutor } = skipExecutor
  ? {}
  : await import('../src/host/code-mode.js')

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

  it('buildToolDocsMap produces byte-identical output to per-tool describeToolCatalog across 120+ tools and collisions', () => {
    const tools = makeLargeToolList()
    const catalog = buildToolCatalog(tools, { mode: 'code-only' })
    const fastDocs = buildToolDocsMap(catalog)

    assert.equal(Object.getPrototypeOf(fastDocs), null)
    assert.equal(Object.keys(fastDocs).length, catalog.length)
    for (const entry of catalog) {
      const expected = describeToolCatalog(catalog, entry.name)
      assert.equal(fastDocs[entry.name], expected, `mismatch for ${entry.name}`)
    }

    // Degenerate case: a tool whose canonical name equals another tool's dotPath,
    // plus leading/trailing whitespace in a tool name.
    const crossCatalog = buildToolCatalog([
      { name: 'mcp__alpha__run', description: 'MCP alpha run', parameters: { type: 'object', properties: { a: { type: 'string' } } } },
      { name: 'mcp.alpha.run', description: 'Literal dotted tool', parameters: { type: 'object', properties: { b: { type: 'number' } } } },
      { name: ' spaced_tool ', description: 'Whitespace padded tool', parameters: { type: 'object', properties: {} } },
    ], { mode: 'code-only' })
    const crossDocs = buildToolDocsMap(crossCatalog)
    for (const entry of crossCatalog) {
      assert.equal(crossDocs[entry.name], describeToolCatalog(crossCatalog, entry.name))
    }
  })

  it('fingerprintToolCatalog is order-independent, invalidates on any schema change, and handles circular inputs safely', () => {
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

    const added = [...base, { name: 'mcp__extra__ping', description: 'Ping', parameters: { type: 'object', properties: {} } }]
    assert.notEqual(fp1, fingerprintToolCatalog(added, 'layered'))

    const sourceChanged = base.map((tool, idx) => (idx === 0 ? { ...tool, plugin: true } : tool))
    assert.notEqual(fp1, fingerprintToolCatalog(sourceChanged, 'hybrid'))

    const circular = { type: 'object' }
    circular.self = circular
    assert.equal(fingerprintToolCatalog([{ name: 'bad', parameters: circular }], 'layered'), null)
  })

  it('CodeModeExecutor memoizes catalog/allTools/toolDocs across identical runs, invalidates on schema changes, and bounds LRU', { skip: skipExecutor }, async (t) => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'dsb-cm-memo-'))
    const root = new Context()
    await mountAgentLoopTestDependencies(root)
    t.after(async () => {
      await root.fiber?.dispose?.()
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
    })

    let currentSchemas = [
      {
        name: 'mcp__demo__alpha',
        description: 'Alpha v1',
        parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
      },
      {
        name: 'mcp__demo__beta',
        description: 'Beta v1',
        parameters: { type: 'object', properties: { n: { type: 'integer' } } },
      },
    ]

    const makeFakeTool = schema => ({
      name: schema.name,
      description: schema.description,
      parameters: schema.parameters,
      execute: async () => 'ok',
    })

    // Return fresh tool/schema wrapper objects on every call to prove content-based memoization hits.
    let fakeTools = currentSchemas.map(makeFakeTool)
    const refreshTools = () => { fakeTools = currentSchemas.map(makeFakeTool) }
    root.tools.definitions = () => fakeTools
    root.tools.executable = (toolName) => fakeTools.find(tool => tool.name === toolName)
    root.tools.schemas = () => currentSchemas.map(s => ({
      name: s.name,
      description: s.description,
      parameters: structuredClone(s.parameters),
    }))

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

    const executor = new CodeModeExecutor(root, {
      mode: 'layered',
      maxResultChars: 8192,
      dryRunPreflight: false,
    }, { workerPool: stubPool, logDir: join(dir, 'logs') })
    t.after(() => executor.dispose())

    const agent = {
      id: 'sess-memo',
      session: {
        id: 'sess-memo',
        header: { cwd: dir },
        append() {},
      },
    }

    const runTool = async (id, name, args) => {
      const res = await executor.execute({
        agent,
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
    assert.equal(capturedRuns[1].catalog, capturedRuns[0].catalog, 'identical schemas must reuse cached allTools')
    assert.equal(capturedRuns[1].bindings, capturedRuns[0].bindings, 'identical schemas must reuse cached workerBindings')
    assert.equal(executor._toolCatalogCache.size, 1)

    // Mutate tool schema description -> must invalidate immediately and emit updated docs.
    currentSchemas = [
      {
        name: 'mcp__demo__alpha',
        description: 'Alpha v2 updated',
        parameters: { type: 'object', properties: { q: { type: 'string' }, strict: { type: 'boolean' } }, required: ['q'] },
      },
      currentSchemas[1],
    ]
    refreshTools()
    await runTool('c3', 'run_code', { code: 'return 1' })
    assert.notEqual(capturedRuns[2].toolDocs, capturedRuns[0].toolDocs, 'schema update must invalidate cached toolDocs')
    assert.match(capturedRuns[2].toolDocs.mcp__demo__alpha, /Alpha v2 updated/)
    assert.match(capturedRuns[2].toolDocs.mcp__demo__alpha, /strict\?: boolean/)
    assert.equal(executor._toolCatalogCache.size, 2)

    // Verify bounded LRU eviction (max 16 entries) across 20 distinct schema sets.
    for (let i = 0; i < 20; i += 1) {
      currentSchemas = [{
        name: `mcp__demo__tool_${i}`,
        description: `Tool ${i}`,
        parameters: { type: 'object', properties: {} },
      }]
      refreshTools()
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
})
