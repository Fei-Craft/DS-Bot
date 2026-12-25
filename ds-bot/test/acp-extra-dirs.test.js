import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { AcpEngine, normalizeAdditionalDirectories } from '../src/host/local-agents/acp.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { LoopbackMcp } from '../src/host/local-agents/mcp.js'

const FAKE_ACP = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))

const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })

function readRecords(path) {
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line))
}

async function collect(stream) {
  const out = { text: '', finish: undefined }
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') out.text += chunk.text
    else if (chunk.type === 'finish') out.finish = chunk.reason
  }
  return out
}

function makeAdapter({ records = {}, acpArgs = [], engineSpec = {}, cwdFor, extraDirsFor } = {}) {
  return new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [] }],
    findExecutable: path => path,
    spawnEngine: (kind, route, spec) => {
      assert.equal(kind, 'acp')
      return new AcpEngine(
        route,
        { ...spec, ...engineSpec, command: process.execPath, args: [FAKE_ACP, ...acpArgs] },
        { findExecutable: path => path },
      )
    },
    record: sessionId => records[sessionId],
    saveRecord: (sessionId, record) => { records[sessionId] = record },
    presetFor: () => 'workspace-write',
    reviewFor: () => false,
    cwdFor,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    extraDirsFor,
    toolsFor: () => [{ name: 'message_bot', description: 'Message another Bot', parameters: { type: 'object', properties: {} } }],
  })
}

const streamOptions = (sessionId, messages, extra = {}) => ({
  provider: 'local-acp-fake',
  model: 'default',
  sessionId,
  messages,
  tools: [{ name: 'message_bot' }],
  signal: AbortSignal.timeout(60_000),
  ...extra,
})

test('normalizeAdditionalDirectories strips cwd, deduplicates in order, and drops blanks/non-strings', () => {
  const base = mkdtempSync(join(tmpdir(), 'dsb-norm-extra-'))
  try {
    const mainDir = join(base, 'main')
    const projA = join(base, 'proj-a')
    const projB = join(base, 'proj-b')
    assert.deepEqual(normalizeAdditionalDirectories(undefined, mainDir), [])
    assert.deepEqual(normalizeAdditionalDirectories([], mainDir), [])
    assert.deepEqual(
      normalizeAdditionalDirectories([null, '', '   ', mainDir, `${mainDir}/`, projA, `${projA}/`, projB, 42, projA, '../proj-b'], mainDir),
      [resolve(projA), resolve(projB)],
    )
    assert.deepEqual(normalizeAdditionalDirectories([mainDir], mainDir), [])
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('AcpEngine sends additionalDirectories on session/new and session/load only when advertised and non-empty', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'dsb-acp-extra-'))
  const engines = []
  t.after(async () => {
    await Promise.allSettled(engines.map(e => e.close()))
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const mainDir = join(base, 'main')
  const projA = join(base, 'proj-a')
  const projB = join(base, 'proj-b')
  mkdirSync(mainDir)
  mkdirSync(projA)
  mkdirSync(projB)

  // 1. Advertises sessionCapabilities.additionalDirectories.
  const capRecord = join(base, 'cap-record.jsonl')
  const capEngine = new AcpEngine('local-acp-fake', {
    name: 'Fake ACP',
    kind: 'acp',
    command: process.execPath,
    args: [FAKE_ACP, '--additional-dirs', '--record', capRecord],
  }, { findExecutable: path => path })
  engines.push(capEngine)

  const s1 = await capEngine.open('s1', {
    cwd: mainDir,
    extraDirs: [mainDir, projA, '', projB, projA],
  })
  assert.equal(capEngine.caps.additionalDirectories, true)
  assert.equal(capEngine.supportsAdditionalDirectories(s1), true)

  // Empty or cwd-only extraDirs must omit additionalDirectories.
  await capEngine.open('s2', {
    cwd: mainDir,
    extraDirs: [mainDir, '  '],
  })

  // session/load forwards deduplicated additionalDirectories.
  await capEngine.open('s1-reload', {
    cwd: mainDir,
    resumeId: s1.acpSessionId,
    extraDirs: [projB, mainDir, projA],
  })

  const capCalls = readRecords(capRecord)
  const newCalls = capCalls.filter(c => c.method === 'session/new')
  const loadCalls = capCalls.filter(c => c.method === 'session/load')
  assert.equal(newCalls.length, 2)
  assert.deepEqual(newCalls[0].params.additionalDirectories, [resolve(projA), resolve(projB)])
  assert.equal('additionalDirectories' in newCalls[1].params, false)
  assert.equal(loadCalls.length, 1)
  assert.deepEqual(loadCalls[0].params.additionalDirectories, [resolve(projB), resolve(projA)])

  // 2. Does NOT advertise additionalDirectories -> omitted on both session/new and session/load.
  const noCapRecord = join(base, 'nocap-record.jsonl')
  const noCapEngine = new AcpEngine('local-acp-fake', {
    name: 'Fake ACP',
    kind: 'acp',
    command: process.execPath,
    args: [FAKE_ACP, '--record', noCapRecord],
  }, { findExecutable: path => path })
  engines.push(noCapEngine)

  const s3 = await noCapEngine.open('s3', { cwd: mainDir, extraDirs: [projA, projB] })
  assert.equal(noCapEngine.caps.additionalDirectories, false)
  assert.equal(noCapEngine.supportsAdditionalDirectories(s3), false)
  await noCapEngine.open('s3-reload', { cwd: mainDir, resumeId: s3.acpSessionId, extraDirs: [projA] })

  const noCapCalls = readRecords(noCapRecord)
  assert.equal(noCapCalls.filter(c => c.method === 'session/new').length, 1)
  assert.equal(noCapCalls.filter(c => c.method === 'session/load').length, 1)
  for (const call of noCapCalls) {
    assert.equal('additionalDirectories' in call.params, false)
  }

  // 3. When session/load fails and falls back to session/new, extraDirs still reaches session/new.
  const fallbackRecord = join(base, 'fallback-record.jsonl')
  const fallbackEngine = new AcpEngine('local-acp-fake', {
    name: 'Fake ACP',
    kind: 'acp',
    command: process.execPath,
    args: [FAKE_ACP, '--additional-dirs', '--fail-load', '--record', fallbackRecord],
  }, { findExecutable: path => path })
  engines.push(fallbackEngine)

  const s4 = await fallbackEngine.open('s4', { cwd: mainDir, resumeId: 'missing-id', extraDirs: [projA] })
  assert.equal(s4.resumed, false)
  const fallbackCalls = readRecords(fallbackRecord)
  const fallbackNew = fallbackCalls.find(c => c.method === 'session/new')
  assert.ok(fallbackNew)
  assert.deepEqual(fallbackNew.params.additionalDirectories, [resolve(projA)])
})

test('AcpEngine safely falls back when CLI rejects additionalDirectories while preserving MCP', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'dsb-acp-extra-fallback-'))
  const engines = []
  const mcps = []
  t.after(async () => {
    await Promise.allSettled(engines.map(e => e.close()))
    for (const mcp of mcps) mcp.close()
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const mainDir = join(base, 'main')
  const projA = join(base, 'proj-a')
  mkdirSync(mainDir)
  mkdirSync(projA)

  const makeMcp = async () => {
    const mcp = new LoopbackMcp(
      () => [{ name: 'message_bot', description: 'Message', parameters: { type: 'object', properties: {} } }],
      async () => 'ok',
    )
    await mcp.listen()
    mcps.push(mcp)
    return mcp
  }

  // 1. Generic -32602 rejection on session/new retries same HTTP MCP mode without additionalDirectories.
  const genericRecord = join(base, 'generic-reject.jsonl')
  const genericEngine = new AcpEngine('local-acp-fake', {
    name: 'Fake ACP',
    kind: 'acp',
    command: process.execPath,
    args: [FAKE_ACP, '--additional-dirs', '--reject-additional-dirs-generic', '--record', genericRecord],
  }, { findExecutable: path => path })
  engines.push(genericEngine)

  const mcp1 = await makeMcp()
  const s1 = await genericEngine.open('s1', { cwd: mainDir, mcp: mcp1, extraDirs: [projA] })
  assert.equal(s1.mcpAttached, true, 'HTTP MCP stays attached after additionalDirectories fallback')
  assert.equal(genericEngine.caps.mcpMode, 'http')
  assert.equal(genericEngine.caps.additionalDirectories, false)
  // Second open should no longer send additionalDirectories at all.
  await genericEngine.open('s2', { cwd: mainDir, mcp: mcp1, extraDirs: [projA] })
  const genericNew = readRecords(genericRecord).filter(c => c.method === 'session/new')
  assert.equal(genericNew.length, 3)
  assert.deepEqual(genericNew[0].params.additionalDirectories, [resolve(projA)])
  assert.equal('additionalDirectories' in genericNew[1].params, false)
  assert.equal('additionalDirectories' in genericNew[2].params, false)

  // 2. session/load rejects additionalDirectories while session/new accepts it.
  const loadRejectRecord = join(base, 'load-reject.jsonl')
  const loadRejectEngine = new AcpEngine('local-acp-fake', {
    name: 'Fake ACP',
    kind: 'acp',
    command: process.execPath,
    args: [FAKE_ACP, '--additional-dirs', '--reject-load-additional-dirs', '--record', loadRejectRecord],
  }, { findExecutable: path => path })
  engines.push(loadRejectEngine)

  const mcp2 = await makeMcp()
  const s3 = await loadRejectEngine.open('s3', { cwd: mainDir, mcp: mcp2, extraDirs: [projA] })
  assert.equal(loadRejectEngine.caps.additionalDirectories, true)
  const s3Reload = await loadRejectEngine.open('s3-reload', { cwd: mainDir, mcp: mcp2, resumeId: s3.acpSessionId, extraDirs: [projA] })
  assert.equal(s3Reload.resumed, true)
  assert.equal(s3Reload.mcpAttached, true)
  assert.equal(loadRejectEngine.caps.mcpMode, 'http')
  assert.equal(loadRejectEngine.caps.additionalDirectories, true, 'session/new capability remains true')
  assert.equal(loadRejectEngine.caps.loadAdditionalDirectories, false)
  assert.equal(loadRejectEngine.supportsAdditionalDirectories(s3Reload), false)
  // Subsequent session/load skips additionalDirectories directly.
  await loadRejectEngine.open('s3-reload-2', { cwd: mainDir, mcp: mcp2, resumeId: s3.acpSessionId, extraDirs: [projA] })
  const loadRejectCalls = readRecords(loadRejectRecord).filter(c => c.method === 'session/load')
  assert.equal(loadRejectCalls.length, 3)
  assert.deepEqual(loadRejectCalls[0].params.additionalDirectories, [resolve(projA)])
  assert.equal('additionalDirectories' in loadRejectCalls[1].params, false)
  assert.equal('additionalDirectories' in loadRejectCalls[2].params, false)

  // 3. HTTP MCP rejection keeps additionalDirectories intact when falling back to stdio MCP.
  const httpRejectRecord = join(base, 'http-reject.jsonl')
  const httpRejectEngine = new AcpEngine('local-acp-fake', {
    name: 'Fake ACP',
    kind: 'acp',
    command: process.execPath,
    args: [FAKE_ACP, '--additional-dirs', '--reject-http-mcp', '--record', httpRejectRecord],
  }, { findExecutable: path => path })
  engines.push(httpRejectEngine)

  const mcp3 = await makeMcp()
  const s4 = await httpRejectEngine.open('s4', { cwd: mainDir, mcp: mcp3, extraDirs: [projA] })
  assert.equal(s4.mcpAttached, true)
  assert.equal(httpRejectEngine.caps.mcpMode, 'stdio')
  assert.equal(httpRejectEngine.caps.additionalDirectories, true)
  const httpRejectNew = readRecords(httpRejectRecord).filter(c => c.method === 'session/new')
  assert.equal(httpRejectNew.length, 3, 'http(extra) -> http(no-extra) -> stdio(extra)')
  assert.deepEqual(httpRejectNew[0].params.additionalDirectories, [resolve(projA)])
  assert.equal('additionalDirectories' in httpRejectNew[1].params, false)
  assert.deepEqual(httpRejectNew[2].params.additionalDirectories, [resolve(projA)])
})

test('AcpEngine worker paths (sessionPerProcess, cwdPerProcess, secretIsolated) forward extraDirs', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'dsb-acp-extra-workers-'))
  const engines = []
  t.after(async () => {
    await Promise.allSettled(engines.map(e => e.close()))
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const mainDir = join(base, 'main')
  const projA = join(base, 'proj-a')
  const projB = join(base, 'proj-b')
  mkdirSync(mainDir)
  mkdirSync(projA)
  mkdirSync(projB)

  // 1. sessionPerProcess + cwdPerProcess (Antigravity topology)
  const agyRecord = join(base, 'agy-record.jsonl')
  const agyEngine = new AcpEngine('local-antigravity', {
    name: 'Antigravity',
    kind: 'acp',
    command: process.execPath,
    args: [FAKE_ACP, '--additional-dirs', '--record', agyRecord],
    cwdPerProcess: true,
    sessionPerProcess: true,
  }, { findExecutable: path => path })
  engines.push(agyEngine)

  const agySession = await agyEngine.open('s-agy', { cwd: mainDir, extraDirs: [projA, projB] })
  assert.equal(agyEngine.caps.additionalDirectories, true)
  assert.equal(agyEngine.supportsAdditionalDirectories(agySession), true)
  const agyCalls = readRecords(agyRecord).filter(c => c.method === 'session/new')
  assert.equal(agyCalls.length, 1)
  assert.deepEqual(agyCalls[0].params.additionalDirectories, [resolve(projA), resolve(projB)])

  // 2. cwdPerProcess-only shared worker keeps per-session extraDirs isolated.
  const cwdRecord = join(base, 'cwd-record.jsonl')
  const cwdEngine = new AcpEngine('local-acp-cwd', {
    name: 'Cwd ACP',
    kind: 'acp',
    command: process.execPath,
    args: [FAKE_ACP, '--additional-dirs', '--record', cwdRecord],
    cwdPerProcess: true,
    sessionPerProcess: false,
  }, { findExecutable: path => path })
  engines.push(cwdEngine)

  await cwdEngine.open('s-cwd-1', { cwd: mainDir, extraDirs: [projA] })
  await cwdEngine.open('s-cwd-2', { cwd: mainDir, extraDirs: [projB] })
  const cwdCalls = readRecords(cwdRecord).filter(c => c.method === 'session/new')
  assert.equal(cwdCalls.length, 2)
  assert.equal(cwdCalls[0].pid, cwdCalls[1].pid, 'sessions in same cwd share one worker process')
  assert.deepEqual(cwdCalls[0].params.additionalDirectories, [resolve(projA)])
  assert.deepEqual(cwdCalls[1].params.additionalDirectories, [resolve(projB)])

  // 3. Secret-isolated worker on a shared ACP engine forwards extraDirs.
  const secretRecord = join(base, 'secret-record.jsonl')
  const secretEngine = new AcpEngine('local-acp-secret', {
    name: 'Secret ACP',
    kind: 'acp',
    command: process.execPath,
    args: [FAKE_ACP, '--additional-dirs', '--record', secretRecord],
    supportsSecretEnv: true,
  }, { findExecutable: path => path })
  engines.push(secretEngine)

  const secretSession = await secretEngine.open('s-secret', {
    cwd: mainDir,
    extraDirs: [projA],
    env: { DSH_SECRET_TEST: 'value' },
  })
  assert.equal(secretEngine.caps.additionalDirectories, true)
  assert.equal(secretEngine.supportsAdditionalDirectories(secretSession), true)
  const secretCalls = readRecords(secretRecord).filter(c => c.method === 'session/new')
  assert.equal(secretCalls.length, 1)
  assert.deepEqual(secretCalls[0].params.additionalDirectories, [resolve(projA)])
})

test('LocalAgentAdapter recycles idle ACP session on extraDirs changes only when supported', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'dsb-adapter-acp-extra-'))
  const adapters = []
  t.after(async () => {
    await Promise.allSettled(adapters.map(a => a.dispose()))
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const mainDir = join(base, 'main')
  const projA = join(base, 'proj-a')
  const projB = join(base, 'proj-b')
  mkdirSync(mainDir)
  mkdirSync(projA)
  mkdirSync(projB)

  // 1. Shared ACP peer advertising additionalDirectories recycles cleanly when extraDirs changes.
  for (const { label, provider, acpExtraArgs } of [
    { label: 'shared ACP', provider: 'local-acp-fake', acpExtraArgs: [] },
    { label: 'sessionPerProcess ACP (Antigravity)', provider: 'local-antigravity', acpExtraArgs: ['--agy-modes', '--agy-catalog'] },
  ]) {
    const recordPath = join(base, `${provider}-record.jsonl`)
    let currentExtras = [projA]
    const adapter = makeAdapter({
      acpArgs: ['--additional-dirs', '--record', recordPath, ...acpExtraArgs],
      cwdFor: async () => mainDir,
      extraDirsFor: () => currentExtras,
    })
    adapters.push(adapter)

    const m1 = user('m1', 'turn one')
    const m2 = user('m2', 'turn two')
    const m3 = user('m3', 'turn three')
    const m4 = user('m4', 'turn four')

    // Turn 1: initial session/new receives [projA].
    const r1 = await collect(adapter.stream(streamOptions('s1', [m1], { provider })))
    assert.equal(r1.finish?.kind, 'stop', `${label}: turn 1`)

    // Turn 2: unchanged extraDirs stays warm (no close/load).
    const r2 = await collect(adapter.stream(streamOptions('s1', [m1, m2], { provider })))
    assert.equal(r2.finish?.kind, 'stop', `${label}: turn 2`)

    // Turn 3: adding projB recycles idle session and passes [projA, projB] to session/load.
    currentExtras = [projA, projB]
    const r3 = await collect(adapter.stream(streamOptions('s1', [m1, m2, m3], { provider })))
    assert.equal(r3.finish?.kind, 'stop', `${label}: turn 3`)

    // Turn 4: clearing extraDirs recycles idle session and omits additionalDirectories on session/load.
    currentExtras = []
    const r4 = await collect(adapter.stream(streamOptions('s1', [m1, m2, m3, m4], { provider })))
    assert.equal(r4.finish?.kind, 'stop', `${label}: turn 4`)

    const calls = readRecords(recordPath)
    const news = calls.filter(c => c.method === 'session/new')
    const closes = calls.filter(c => c.method === 'session/close')
    const loads = calls.filter(c => c.method === 'session/load')
    assert.equal(news.length, 1, `${label}: single session/new`)
    assert.deepEqual(news[0].params.additionalDirectories, [resolve(projA)], `${label}: initial additionalDirectories`)
    assert.equal(closes.length, 2, `${label}: recycled twice on extraDirs change`)
    assert.equal(loads.length, 2, `${label}: reloaded twice`)
    assert.deepEqual(loads[0].params.additionalDirectories, [resolve(projA), resolve(projB)], `${label}: reloaded with updated extraDirs`)
    assert.equal('additionalDirectories' in loads[1].params, false, `${label}: cleared extraDirs omits field`)
  }

  // 2. ACP engine NOT advertising additionalDirectories must NOT recycle idle sessions when extraDirs changes.
  const noCapRecord = join(base, 'adapter-nocap-record.jsonl')
  let noCapExtras = [projA]
  const noCapAdapter = makeAdapter({
    acpArgs: ['--record', noCapRecord],
    cwdFor: async () => mainDir,
    extraDirsFor: () => noCapExtras,
  })
  adapters.push(noCapAdapter)

  const u1 = user('m1', 'first')
  const u2 = user('m2', 'second')
  await collect(noCapAdapter.stream(streamOptions('s-nocap', [u1])))
  noCapExtras = [projA, projB]
  await collect(noCapAdapter.stream(streamOptions('s-nocap', [u1, u2])))

  const noCapCalls = readRecords(noCapRecord)
  assert.equal(noCapCalls.filter(c => c.method === 'session/new').length, 1)
  assert.equal(noCapCalls.filter(c => c.method === 'session/close').length, 0)
  assert.equal(noCapCalls.filter(c => c.method === 'session/load').length, 0)

  // 3. When session/load rejects additionalDirectories on recycle, adapter falls back cleanly and stops recycling.
  const loadRejectRecord = join(base, 'adapter-load-reject.jsonl')
  let lrExtras = [projA]
  const lrAdapter = makeAdapter({
    acpArgs: ['--additional-dirs', '--reject-load-additional-dirs', '--record', loadRejectRecord],
    cwdFor: async () => mainDir,
    extraDirsFor: () => lrExtras,
  })
  adapters.push(lrAdapter)

  const a1 = user('m1', 'one')
  const a2 = user('m2', 'two')
  const a3 = user('m3', 'three')
  await collect(lrAdapter.stream(streamOptions('s-lr', [a1])))
  lrExtras = [projB]
  await collect(lrAdapter.stream(streamOptions('s-lr', [a1, a2])))
  lrExtras = [projA, projB]
  await collect(lrAdapter.stream(streamOptions('s-lr', [a1, a2, a3])))

  const lrCalls = readRecords(loadRejectRecord)
  assert.equal(lrCalls.filter(c => c.method === 'session/new').length, 1)
  assert.equal(lrCalls.filter(c => c.method === 'session/close').length, 1, 'stops recycling after learning session/load rejects additionalDirectories')
  const lrLoads = lrCalls.filter(c => c.method === 'session/load')
  assert.equal(lrLoads.length, 2, 'first attempt with additionalDirectories, immediate retry without')
  assert.deepEqual(lrLoads[0].params.additionalDirectories, [resolve(projB)])
  assert.equal('additionalDirectories' in lrLoads[1].params, false)
})

test('AcpEngine isolates loadAdditionalDirectories per worker and preserves healthy worker recycling on extraDir removal', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'dsb-acp-worker-cap-iso-'))
  const engines = []
  const adapters = []
  t.after(async () => {
    await Promise.allSettled([...engines.map(e => e.close()), ...adapters.map(a => a.dispose())])
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const wsA = join(base, 'ws-a')
  const wsB = join(base, 'ws-b')
  const projA = join(base, 'proj-a')
  const projB = join(base, 'proj-b')
  mkdirSync(wsA)
  mkdirSync(wsB)
  mkdirSync(projA)
  mkdirSync(projB)

  // 1. Direct AcpEngine check: Worker B rejecting additionalDirectories on session/load
  // must NOT pollute parent caps or Worker A's supportsAdditionalDirectories(sessionA).
  const engineRecord = join(base, 'engine-iso.jsonl')
  const engine = new AcpEngine('local-acp-cwd', {
    name: 'Cwd ACP',
    kind: 'acp',
    command: process.execPath,
    args: [FAKE_ACP, '--additional-dirs', `--reject-load-additional-dirs-cwd=${wsB}`, '--record', engineRecord],
    cwdPerProcess: true,
    sessionPerProcess: false,
  }, { findExecutable: path => path })
  engines.push(engine)

  const sessionA = await engine.open('s-a', { cwd: wsA, extraDirs: [projA, projB] })
  const sessionB = await engine.open('s-b', { cwd: wsB, extraDirs: [projA] })
  assert.equal(engine.supportsAdditionalDirectories(sessionA), true)
  assert.equal(engine.supportsAdditionalDirectories(sessionB), true)

  const reloadedB = await engine.open('s-b', { cwd: wsB, resumeId: sessionB.acpSessionId, extraDirs: [projB] })
  assert.equal(reloadedB.resumed, true)
  assert.equal(engine.supportsAdditionalDirectories(reloadedB), false, 'Worker B records loadAdditionalDirectories = false')
  assert.equal(engine.caps.loadAdditionalDirectories, undefined, 'parent caps must not copy worker loadAdditionalDirectories = false')
  assert.equal(engine.supportsAdditionalDirectories(sessionA), true, 'healthy Worker A remains unaffected by Worker B')

  // syncWorkerCaps must not overwrite healthy additionalDirectories = true with false.
  const degradedWorker = { caps: { additionalDirectories: false, loadAdditionalDirectories: false } }
  engine.syncWorkerCaps(degradedWorker)
  assert.equal(engine.caps.additionalDirectories, true)
  assert.equal(engine.caps.loadAdditionalDirectories, undefined)

  // 2. End-to-end LocalAgentAdapter check: after Worker B rejects additionalDirectories
  // on session/load, removing an extraDir on healthy Worker A still recycles and passes
  // the reduced list, then omits additionalDirectories when emptied.
  const adapterRecord = join(base, 'adapter-iso.jsonl')
  const extrasBySession = { 's-a': [projA, projB], 's-b': [projA] }
  const cwdBySession = { 's-a': wsA, 's-b': wsB }
  const adapter = makeAdapter({
    acpArgs: ['--additional-dirs', `--reject-load-additional-dirs-cwd=${wsB}`, '--record', adapterRecord],
    engineSpec: { cwdPerProcess: true, sessionPerProcess: false },
    cwdFor: async sid => cwdBySession[sid],
    extraDirsFor: sid => extrasBySession[sid],
  })
  adapters.push(adapter)

  const a1 = user('a1', 'hello a1')
  const a2 = user('a2', 'hello a2')
  const a3 = user('a3', 'hello a3')
  const b1 = user('b1', 'hello b1')
  const b2 = user('b2', 'hello b2')
  const b3 = user('b3', 'hello b3')

  await collect(adapter.stream(streamOptions('s-a', [a1])))
  await collect(adapter.stream(streamOptions('s-b', [b1])))

  // Trigger rejection on Worker B via session/load recycle.
  extrasBySession['s-b'] = [projB]
  await collect(adapter.stream(streamOptions('s-b', [b1, b2])))

  // Removing projB on healthy session s-a MUST recycle and reload with reduced [projA].
  extrasBySession['s-a'] = [projA]
  await collect(adapter.stream(streamOptions('s-a', [a1, a2])))

  // Removing the last extraDir on s-a MUST recycle and omit additionalDirectories.
  extrasBySession['s-a'] = []
  await collect(adapter.stream(streamOptions('s-a', [a1, a2, a3])))

  // Worker B should NOT recycle again on further changes.
  extrasBySession['s-b'] = [projA, projB]
  await collect(adapter.stream(streamOptions('s-b', [b1, b2, b3])))

  const calls = readRecords(adapterRecord)
  const loadsA = calls.filter(c => c.method === 'session/load' && c.params.cwd === wsA)
  const loadsB = calls.filter(c => c.method === 'session/load' && c.params.cwd === wsB)
  assert.equal(loadsA.length, 2, 'healthy Worker A recycled for both extraDir removals')
  assert.deepEqual(loadsA[0].params.additionalDirectories, [resolve(projA)], 'first removal sends reduced list')
  assert.equal('additionalDirectories' in loadsA[1].params, false, 'emptying extraDirs omits additionalDirectories')
  assert.equal(loadsB.length, 2, 'Worker B only tried load once (+ immediate fallback without additionalDirectories) and stopped recycling')
  assert.deepEqual(loadsB[0].params.additionalDirectories, [resolve(projB)])
  assert.equal('additionalDirectories' in loadsB[1].params, false)
})

test('AcpEngine session/load fallback preserves -32015 busy retries and stricter MCP error attribution', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'dsb-acp-load-busy-'))
  const engines = []
  const mcps = []
  t.after(async () => {
    await Promise.allSettled(engines.map(e => e.close()))
    for (const mcp of mcps) mcp.close()
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const mainDir = join(base, 'main')
  const projA = join(base, 'proj-a')
  mkdirSync(mainDir)
  mkdirSync(projA)

  const makeMcp = async () => {
    const mcp = new LoopbackMcp(
      () => [{ name: 'message_bot', description: 'Message', parameters: { type: 'object', properties: {} } }],
      async () => 'ok',
    )
    await mcp.listen()
    mcps.push(mcp)
    return mcp
  }

  // 1. session/load returns -32602 (with additionalDirectories) -> retry without
  // additionalDirectories returns -32015 (busy) -> next busy retry succeeds.
  // Verify for both resumeOnly: false (must not fall through to session/new) and
  // resumeOnly: true (must not throw LOCAL_AGENT_SESSION_LOST).
  for (const resumeOnly of [false, true]) {
    const recordPath = join(base, `busy-resumeonly-${resumeOnly}.jsonl`)
    const engine = new AcpEngine('local-devin', {
      id: 'devin-cli',
      name: 'Devin',
      kind: 'acp',
      command: process.execPath,
      args: [FAKE_ACP, '--additional-dirs', '--reject-load-additional-dirs', '--load-busy-once', '--record', recordPath],
    }, { findExecutable: path => path })
    engines.push(engine)

    const mcp = await makeMcp()
    const initial = await engine.open('s1', { cwd: mainDir, mcp, extraDirs: [projA] })
    const reloaded = await engine.open('s1-reload', {
      cwd: mainDir,
      mcp,
      resumeId: initial.acpSessionId,
      resumeOnly,
      extraDirs: [projA],
    })
    assert.equal(reloaded.resumed, true, `resumeOnly=${resumeOnly}: loaded === true`)
    assert.equal(reloaded.acpSessionId, initial.acpSessionId, `resumeOnly=${resumeOnly}: same sessionId preserved`)
    assert.equal(reloaded.mcpAttached, true, `resumeOnly=${resumeOnly}: MCP preserved`)
    assert.equal(engine.caps.additionalDirectories, true)
    assert.equal(engine.caps.loadAdditionalDirectories, false)

    const calls = readRecords(recordPath)
    const newCalls = calls.filter(c => c.method === 'session/new')
    const loadCalls = calls.filter(c => c.method === 'session/load')
    assert.equal(newCalls.length, 1, `resumeOnly=${resumeOnly}: session/new is never called on reload`)
    assert.equal(loadCalls.length, 3, `resumeOnly=${resumeOnly}: -32602 -> -32015 -> success`)
    assert.deepEqual(loadCalls[0].params.additionalDirectories, [resolve(projA)])
    assert.equal('additionalDirectories' in loadCalls[1].params, false)
    assert.equal('additionalDirectories' in loadCalls[2].params, false)
  }

  // 2. MCP error echoing param names (including additionalDirectories in error.data)
  // probes HTTP without additionalDirectories once, then restores additionalDirectories
  // for stdio without poisoning capabilities.
  const echoRecord = join(base, 'mcp-echo.jsonl')
  const echoEngine = new AcpEngine('local-acp-fake', {
    name: 'Fake ACP',
    kind: 'acp',
    command: process.execPath,
    args: [FAKE_ACP, '--additional-dirs', '--reject-http-mcp-echo-params', '--record', echoRecord],
  }, { findExecutable: path => path })
  engines.push(echoEngine)

  const mcpEcho = await makeMcp()
  const sEcho = await echoEngine.open('s-echo', { cwd: mainDir, mcp: mcpEcho, extraDirs: [projA] })
  assert.equal(sEcho.mcpAttached, true)
  assert.equal(echoEngine.caps.mcpMode, 'stdio')
  assert.equal(echoEngine.caps.additionalDirectories, true)
  const echoNews = readRecords(echoRecord).filter(c => c.method === 'session/new')
  assert.equal(echoNews.length, 3, 'http(extra) -> http(no-extra) -> stdio(extra)')
  assert.deepEqual(echoNews[0].params.additionalDirectories, [resolve(projA)])
  assert.equal('additionalDirectories' in echoNews[1].params, false)
  assert.deepEqual(echoNews[2].params.additionalDirectories, [resolve(projA)])

  // 3. Generic -32602 caused by HTTP MCP (where retry without additionalDirectories
  // also fails) must NOT poison additionalDirectories = false; stdio retry sends it.
  const genericHttpRecord = join(base, 'mcp-generic.jsonl')
  const genericHttpEngine = new AcpEngine('local-acp-fake', {
    name: 'Fake ACP',
    kind: 'acp',
    command: process.execPath,
    args: [FAKE_ACP, '--additional-dirs', '--reject-http-mcp-generic', '--record', genericHttpRecord],
  }, { findExecutable: path => path })
  engines.push(genericHttpEngine)

  const mcpGeneric = await makeMcp()
  const sGeneric = await genericHttpEngine.open('s-generic', { cwd: mainDir, mcp: mcpGeneric, extraDirs: [projA] })
  assert.equal(sGeneric.mcpAttached, true)
  assert.equal(genericHttpEngine.caps.mcpMode, 'stdio')
  assert.equal(genericHttpEngine.caps.additionalDirectories, true, 'generic HTTP MCP failure does not poison additionalDirectories')
  const genericHttpNews = readRecords(genericHttpRecord).filter(c => c.method === 'session/new')
  assert.equal(genericHttpNews.length, 3, 'http(extra) -> http(no-extra) -> stdio(extra)')
  assert.deepEqual(genericHttpNews[0].params.additionalDirectories, [resolve(projA)])
  assert.equal('additionalDirectories' in genericHttpNews[1].params, false)
  assert.deepEqual(genericHttpNews[2].params.additionalDirectories, [resolve(projA)])
})

test('shared peer still recycles an active session on extraDir removal even after another session degrades loadAdditionalDirectories (A-03)', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'dsb-acp-extra-shared-'))
  const mainDir = join(base, 'main')
  const projA = join(base, 'proj-a')
  const projB = join(base, 'proj-b')
  const projC = join(base, 'proj-c')
  const rejectCwd = join(base, 'reject-cwd')
  mkdirSync(mainDir, { recursive: true })
  mkdirSync(projA, { recursive: true })
  mkdirSync(projB, { recursive: true })
  mkdirSync(projC, { recursive: true })
  mkdirSync(rejectCwd, { recursive: true })
  const recordFile = join(base, 'shared-peer.jsonl')

  let extraDirsA = [projA, projB]
  const records = {}
  const adapter = makeAdapter({
    records,
    acpArgs: ['--additional-dirs', '--record', recordFile],
    cwdFor: sessionId => (sessionId === 's-b' ? rejectCwd : mainDir),
    extraDirsFor: sessionId => (sessionId === 's-b' ? [projA] : extraDirsA),
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  // 1. Open session A with [projA, projB] on the shared peer.
  const r1 = await collect(adapter.stream(streamOptions('s-a', [user('u1', 'turn 1')])))
  assert.equal(r1.finish?.kind, 'stop')
  const liveA = adapter.live.get('s-a')
  assert.ok(liveA?.engineSession)
  assert.deepEqual(liveA.engineSession.grantedAdditionalDirectories, [resolve(projA), resolve(projB)])

  // 2. Another session on the SAME shared peer degrades `caps.loadAdditionalDirectories = false`.
  liveA.engine.caps.loadAdditionalDirectories = false
  assert.equal(liveA.engine.supportsAdditionalDirectories(liveA.engineSession), false)

  // Adding a new directory does NOT cause unnecessary churn on a degraded peer.
  assert.equal(liveA.engine.shouldRecycleForExtraDirs(liveA.engineSession, [projA, projB, projC]), false)
  // Removing ANY previously granted directory MUST still trigger recycling.
  assert.equal(liveA.engine.shouldRecycleForExtraDirs(liveA.engineSession, [projA]), true)

  // 3. Remove projB from session A and run turn 2: adapter must recycle session A
  // (closing the old session and reloading without the revoked directory).
  extraDirsA = [projA]
  const r2 = await collect(adapter.stream(streamOptions('s-a', [user('u1', 'turn 1'), user('u2', 'turn 2')])))
  assert.equal(r2.finish?.kind, 'stop')

  const calls = readRecords(recordFile)
  const closes = calls.filter(c => c.method === 'session/close')
  const loads = calls.filter(c => c.method === 'session/load')
  assert.equal(closes.length, 1, 'shared-peer session A closed when granted extraDir was revoked')
  assert.equal(loads.length, 1, 'shared-peer session A reloaded after revocation')
  assert.equal('additionalDirectories' in loads[0].params, false, 'degraded peer omits additionalDirectories on load')
  assert.deepEqual(liveA.engineSession.grantedAdditionalDirectories, [])
})

test('AcpEngine degrades additionalDirectories on same HTTP MCP transport when -32602 validator error echoes mcpServers in error.data', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'dsb-acp-extra-echo-mcp-'))
  const engines = []
  const mcps = []
  t.after(async () => {
    await Promise.allSettled(engines.map(e => e.close()))
    for (const mcp of mcps) mcp.close()
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const mainDir = join(base, 'main')
  const projA = join(base, 'proj-a')
  mkdirSync(mainDir)
  mkdirSync(projA)

  const makeMcp = async () => {
    const mcp = new LoopbackMcp(
      () => [{ name: 'message_bot', description: 'Message', parameters: { type: 'object', properties: {} } }],
      async () => 'ok',
    )
    await mcp.listen()
    mcps.push(mcp)
    return mcp
  }

  // 1. session/new rejects additionalDirectories with -32602 and echoes
  // { received: ['cwd', 'mcpServers', 'additionalDirectories'] } in error.data.
  const newEchoRecord = join(base, 'new-echo-reject.jsonl')
  const newEchoEngine = new AcpEngine('local-acp-fake', {
    name: 'Fake ACP',
    kind: 'acp',
    command: process.execPath,
    args: [FAKE_ACP, '--additional-dirs', '--reject-additional-dirs-echo-params', '--record', newEchoRecord],
  }, { findExecutable: path => path })
  engines.push(newEchoEngine)

  const mcp1 = await makeMcp()
  const s1 = await newEchoEngine.open('s1', { cwd: mainDir, mcp: mcp1, extraDirs: [projA] })
  assert.equal(s1.mcpAttached, true, 'HTTP MCP stays attached after no-extra retry')
  assert.equal(newEchoEngine.caps.mcpMode, 'http', 'HTTP MCP transport preserved')
  assert.equal(newEchoEngine.caps.additionalDirectories, false, 'additionalDirectories degraded after no-extra retry succeeded')

  await newEchoEngine.open('s2', { cwd: mainDir, mcp: mcp1, extraDirs: [projA] })
  const newEchoCalls = readRecords(newEchoRecord).filter(c => c.method === 'session/new')
  assert.equal(newEchoCalls.length, 3, 'initial with extra -> retry without extra on HTTP -> cached without extra')
  assert.deepEqual(newEchoCalls[0].params.additionalDirectories, [resolve(projA)])
  assert.equal('additionalDirectories' in newEchoCalls[1].params, false)
  assert.equal('additionalDirectories' in newEchoCalls[2].params, false)
  for (const call of newEchoCalls) {
    assert.equal(call.params.mcpServers?.[0]?.type, 'http', 'every attempt stays on HTTP MCP')
  }

  // 2. session/load rejects additionalDirectories with -32602 and echoes
  // { received: ['cwd', 'mcpServers', 'sessionId', 'additionalDirectories'] } in error.data.
  const loadEchoRecord = join(base, 'load-echo-reject.jsonl')
  const loadEchoEngine = new AcpEngine('local-acp-fake', {
    name: 'Fake ACP',
    kind: 'acp',
    command: process.execPath,
    args: [FAKE_ACP, '--additional-dirs', '--reject-load-additional-dirs-echo-params', '--record', loadEchoRecord],
  }, { findExecutable: path => path })
  engines.push(loadEchoEngine)

  const mcp2 = await makeMcp()
  const s3 = await loadEchoEngine.open('s3', { cwd: mainDir, mcp: mcp2, extraDirs: [projA] })
  assert.equal(loadEchoEngine.caps.additionalDirectories, true)
  assert.equal(loadEchoEngine.caps.mcpMode, 'http')

  const s3Reload = await loadEchoEngine.open('s3-reload', {
    cwd: mainDir,
    mcp: mcp2,
    resumeId: s3.acpSessionId,
    extraDirs: [projA],
  })
  assert.equal(s3Reload.resumed, true)
  assert.equal(s3Reload.mcpAttached, true)
  assert.equal(loadEchoEngine.caps.mcpMode, 'http', 'HTTP MCP transport preserved on session/load fallback')
  assert.equal(loadEchoEngine.caps.additionalDirectories, true, 'session/new capability remains intact')
  assert.equal(loadEchoEngine.caps.loadAdditionalDirectories, false, 'session/load capability degraded')

  await loadEchoEngine.open('s3-reload-2', {
    cwd: mainDir,
    mcp: mcp2,
    resumeId: s3.acpSessionId,
    extraDirs: [projA],
  })
  const loadEchoCalls = readRecords(loadEchoRecord).filter(c => c.method === 'session/load')
  assert.equal(loadEchoCalls.length, 3, 'initial load with extra -> retry without extra on HTTP -> cached without extra')
  assert.deepEqual(loadEchoCalls[0].params.additionalDirectories, [resolve(projA)])
  assert.equal('additionalDirectories' in loadEchoCalls[1].params, false)
  assert.equal('additionalDirectories' in loadEchoCalls[2].params, false)
  for (const call of loadEchoCalls) {
    assert.equal(call.params.mcpServers?.[0]?.type, 'http', 'every session/load attempt stays on HTTP MCP')
  }
})

test('LocalAgentAdapter serializes extraDirs recycle so overlapping opens never issue session/load before session/close settles', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'dsb-acp-extra-recycle-race-'))
  const adapters = []
  t.after(async () => {
    await Promise.allSettled(adapters.map(a => a.dispose()))
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const mainDir = join(base, 'main')
  const projA = join(base, 'proj-a')
  const projB = join(base, 'proj-b')
  const projC = join(base, 'proj-c')
  mkdirSync(mainDir)
  mkdirSync(projA)
  mkdirSync(projB)
  mkdirSync(projC)

  const recordPath = join(base, 'race-record.jsonl')
  let currentExtras = [projA]
  const adapter = makeAdapter({
    acpArgs: ['--additional-dirs', '--record', recordPath],
    cwdFor: async () => mainDir,
    extraDirsFor: () => currentExtras,
  })
  adapters.push(adapter)

  const u1 = user('u1', 'turn one')
  const u2 = user('u2', 'turn two')
  const u3 = user('u3', 'turn three')

  // Warm up the shared-peer ACP session with [projA].
  const first = await collect(adapter.stream(streamOptions('s-race', [u1])))
  assert.equal(first.finish?.kind, 'stop')
  const live = adapter.live.get('s-race')
  assert.ok(live?.engineSession)
  assert.equal(live.state, 'idle')

  // Gate closeSession and instrument exact RPC ordering on the shared peer.
  const timeline = []
  let closeEntered
  const closeEnteredPromise = new Promise(resolve => { closeEntered = resolve })
  let releaseClose
  const closeGate = new Promise(resolve => { releaseClose = resolve })

  const origCloseSession = live.engine.closeSession.bind(live.engine)
  live.engine.closeSession = async (...args) => {
    timeline.push('closeSession:start')
    closeEntered()
    await closeGate
    const result = await origCloseSession(...args)
    timeline.push('closeSession:settled')
    return result
  }

  const origRequest = live.engine.peer.request.bind(live.engine.peer)
  live.engine.peer.request = (method, params, opts) => {
    timeline.push(`rpc:${method}:start`)
    return origRequest(method, params, opts).then((res) => {
      timeline.push(`rpc:${method}:settled`)
      return res
    })
  }

  // Change extraDirs and trigger two overlapping openLiveSession calls.
  currentExtras = [projA, projB]
  const open1 = adapter.openLiveSession(live, 's-race', streamOptions('s-race', [u1, u2]))
  await closeEnteredPromise

  // Caller 2 enters while Caller 1's session/close is still in flight.
  const open2 = adapter.openLiveSession(live, 's-race', streamOptions('s-race', [u1, u2, u3]))
  await new Promise(resolve => setTimeout(resolve, 40))

  // While session/close has not resolved, session/load MUST NOT have started.
  assert.equal(timeline.includes('rpc:session/load:start'), false, 'session/load must wait for in-flight session/close')
  assert.ok(live.extraDirsRecycle !== undefined, 'extraDirsRecycle barrier stays installed while closeSession is pending')

  releaseClose()
  await Promise.all([open1, open2])

  assert.equal(live.extraDirsRecycle, undefined, 'extraDirsRecycle barrier cleared after recycle')
  const closeSettledIdx = timeline.indexOf('rpc:session/close:settled')
  const closeFnSettledIdx = timeline.indexOf('closeSession:settled')
  const loadStartIdx = timeline.indexOf('rpc:session/load:start')
  assert.notEqual(closeSettledIdx, -1, 'session/close completed')
  assert.notEqual(loadStartIdx, -1, 'session/load ran')
  assert.ok(closeSettledIdx < loadStartIdx, `expected session/close to settle before session/load starts: ${JSON.stringify(timeline)}`)
  assert.ok(closeFnSettledIdx < loadStartIdx, `expected closeSession to finish before session/load starts: ${JSON.stringify(timeline)}`)
  assert.deepEqual(live.engineSession.grantedAdditionalDirectories, [resolve(projA), resolve(projB)])

  const calls = readRecords(recordPath)
  assert.equal(calls.filter(c => c.method === 'session/close').length, 1, 'single session/close across overlapping opens')
  assert.equal(calls.filter(c => c.method === 'session/load').length, 1, 'single session/load across overlapping opens')
  assert.deepEqual(calls.find(c => c.method === 'session/load').params.additionalDirectories, [resolve(projA), resolve(projB)])

  // Also verify an in-flight openingSession is not clobbered if extraDirs changes mid-open.
  let loadEntered
  const loadEnteredPromise = new Promise(resolve => { loadEntered = resolve })
  let releaseLoad
  const loadGate = new Promise(resolve => { releaseLoad = resolve })
  let gateNextLoad = true

  live.engine.closeSession = origCloseSession
  live.engine.peer.request = (method, params, opts) => {
    if (method === 'session/load' && gateNextLoad) {
      gateNextLoad = false
      loadEntered()
      return loadGate.then(() => origRequest(method, params, opts))
    }
    return origRequest(method, params, opts)
  }

  currentExtras = [projA, projC]
  const open3 = adapter.openLiveSession(live, 's-race', streamOptions('s-race', [u1, u2]))
  await loadEnteredPromise
  assert.ok(live.openingSession !== undefined, 'openingSession is in flight')

  // Change extraDirs again while openingSession is active and enter concurrently.
  currentExtras = [projB]
  const open4 = adapter.openLiveSession(live, 's-race', streamOptions('s-race', [u1, u2, u3]))
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(live.extraDirsRecycle, undefined, 'concurrent caller must not recycle while openingSession is active')

  releaseLoad()
  await Promise.all([open3, open4])
  assert.ok(live.engineSession !== undefined, 'active open completed without being clobbered')
  assert.deepEqual(live.engineSession.grantedAdditionalDirectories, [resolve(projA), resolve(projC)])
})
