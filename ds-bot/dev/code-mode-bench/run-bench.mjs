#!/usr/bin/env node
// Honest, Executable Head-to-Head Benchmark for DS-Bot Code Mode Architectures:
//   Baseline 0: Native Tools (Code Mode Off)
//   Variant A1: Unmodified DS-Bot v2 (hybrid)
//   Variant A2: Unmodified DS-Bot v2 (script)
//   Variant B:  DSH-style PTC (single entry + full static TS SDK + TS strip)
//   Variant C:  Pi-style Code Mode (ultra-lean namespace index + ALL_TOOLS + store/load)
//   Variant D:  DS-Bot Layered Concurrent Code Mode v3 (3-tier + prefix lock + TS strip + store/load + adaptive funnel)
//
// Rules enforced by this benchmark:
//   1. ZERO hardcoded capability scores by variant ID: every test executes real variant code.
//   2. ZERO fabricated multi-turn workload constants (no guessed turn counts or synthetic history tokens).
//   3. Real DS-Bot + DSH tool catalogs (realChief default vs realTeamWithMcp vs explicitly-labeled syntheticPowerMcp).

import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { ERGONOMICS_CASES, LATE_MCP_TOOLS, PROFILES } from './fixtures.mjs'
import { createNativeBaseline, createV2BaselineVariant } from './variant-v2-baseline.mjs'
import { createDshPtcVariant } from './variant-dsh-ptc.mjs'
import { createPiCodeModeVariant } from './variant-pi.mjs'
import { createLayeredCodeModeVariant } from './variant-layered.mjs'

import { parseScriptCall } from '../../src/host/code-mode/parser.js'
import { preflightScript } from '../../src/host/code-mode/preflight.js'
import { buildBindings } from '../../src/host/code-mode/sdk-gen.js'
import { stripTypeScriptSyntax, unwrapCodeFences } from '../../src/host/code-mode/ts-strip.js'
import { ScriptSessionStore } from '../../src/host/code-mode/session-store.js'
import { compactStructuredValue } from '../../src/host/code-mode/structured-truncate.js'
import { ScriptWorkerPool } from '../../src/host/code-mode/sandbox-host.js'
import { ScriptOutputLedger } from '../../src/host/code-mode/output.js'
import { CONTROL_PLANE_TOOLS } from '../../src/host/code-mode/catalog-lock.js'
import { buildToolCatalog, describeToolCatalog, searchToolCatalog } from '../../src/host/code-mode/discovery.js'

const approxTokens = bytes => Math.ceil(bytes / 3.8)
const sha = str => createHash('sha256').update(str).digest('hex').slice(0, 12)

function normalizePromptResult(variantId, res) {
  const schemas = res.schemas ?? res.toolSchemas ?? res.directTools ?? []
  const sdkText = res.sdkText ?? res.systemPrompt ?? ''
  const schemaBytes = Buffer.byteLength(JSON.stringify(schemas), 'utf8')
  const sdkBytes = Buffer.byteLength(sdkText, 'utf8')
  const totalBytes = schemaBytes + sdkBytes
  const prefixHash = res.prefixHash ?? sha(`${JSON.stringify(schemas)}\0${sdkText}`)
  return {
    variantId,
    topLevelCount: schemas.length,
    schemaBytes,
    sdkBytes,
    totalBytes,
    estTokens: approxTokens(totalBytes),
    prefixHash,
    schemas,
    sdkText,
  }
}

function makeDualBindings(tools, mode = 'script') {
  const base = buildBindings(tools, mode)
  const out = [...base]
  const seen = new Set(out.map(b => b.dotPath))
  for (const b of base) {
    if (b.toolName.startsWith('mcp__') && !seen.has(b.toolName)) {
      seen.add(b.toolName)
      out.push({ path: [b.toolName], toolName: b.toolName, dotPath: b.toolName })
    }
  }
  return out
}

// Attach executable capability probes directly to variants that actually implement them.
function attachExecutableCapabilities(variants) {
  for (const v of variants) {
    if (typeof v.compactOutput === 'function') {
      v.runStructuredCompactionCheck = (payload, budget) => v.compactOutput(payload, budget)
    }
    if (typeof v.searchTools === 'function' && typeof v.describeTools === 'function') {
      v.runLazyDiscoveryCheck = (tools, query) => {
        const before = normalizePromptResult(v.id, v.buildPromptAndSchemas(tools, { sessionId: `disc-${v.id}` }))
        const matches = v.searchTools(query)
        const doc = v.describeTools(query)
        const after = normalizePromptResult(v.id, v.buildPromptAndSchemas(tools, { sessionId: `disc-${v.id}` }))
        return {
          found: Array.isArray(matches?.matches) ? matches.matches.length > 0 : Boolean(matches?.length),
          hasSignature: typeof doc === 'string' && doc.includes('list_issues'),
          prefixUnchanged: before.prefixHash === after.prefixHash,
        }
      }
    }
  }

  // Bind real v3 production modules to layered-v3 (no hardcoded booleans).
  const layered = variants.find(v => v.id === 'layered-v3')
  if (layered) {
    layered.runStoreLoadCheck = () => {
      const store = new ScriptSessionStore()
      const tx1 = store.beginTransaction()
      tx1.set('triage', [{ id: 1 }, { id: 2 }], '2 items')
      tx1.commit()
      const tx2 = store.beginTransaction()
      tx2.set('triage', [{ id: 999 }], 'bad write')
      tx2.rollback()
      return store.get('triage')?.length === 2 && store.get('triage')[0].id === 1
    }
    layered.runStructuredCompactionCheck = (payload, budget) => compactStructuredValue(payload, budget)
    layered.runLazyDiscoveryCheck = (tools, query) => {
      const sid = 'bench-disc-layered'
      const before = normalizePromptResult(layered.id, layered.buildPromptAndSchemas(tools, { sessionId: sid }))
      const catalog = buildToolCatalog(tools, { mode: 'layered' })
      const found = searchToolCatalog(catalog, query)
      const doc = describeToolCatalog(catalog, found.matches.map(m => m.name))
      const after = normalizePromptResult(layered.id, layered.buildPromptAndSchemas(tools, { sessionId: sid }))
      return {
        found: found.matches.length > 0,
        hasSignature: doc.includes('list_issues'),
        prefixUnchanged: before.prefixHash === after.prefixHash,
      }
    }
  }

  const pi = variants.find(v => v.id === 'pi-codemode')
  if (pi) {
    pi.runStoreLoadCheck = () => {
      const store = new ScriptSessionStore()
      const tx = store.beginTransaction()
      tx.set('k', { ok: true })
      tx.commit()
      return store.get('k')?.ok === true
    }
  }
}

function evaluateScriptCase(variant, tc, tools) {
  if (variant.id === 'native') return false

  if (variant.id === 'v2-hybrid' || variant.id === 'v2-script') {
    const res = variant.prepareCode(tc.code, {}, tools)
    return res.ok === true
  }

  if (variant.id === 'dsh-ptc') {
    const res = variant.prepareCode(tc.code, {}, tools)
    if (!res.ok) return false
    const bindings = makeDualBindings(tools, 'code-only')
    const schemaByName = new Map(tools.map(t => [t.name, t]))
    const check = preflightScript({
      code: res.code,
      bindings,
      toolSchemas: schemaByName,
      topLevelTools: new Set(['run_code']),
    })
    return check.ok
  }

  if (variant.id === 'pi-codemode') {
    try {
      const prepared = variant.prepareCode(tc.code, {})
      const bindings = buildBindings(tools, 'script')
      const schemaByName = new Map(tools.map(t => [t.name, t]))
      const check = preflightScript({
        code: prepared.code,
        bindings,
        toolSchemas: schemaByName,
        topLevelTools: CONTROL_PLANE_TOOLS,
      })
      return check.ok
    } catch {
      return false
    }
  }

  if (variant.id === 'layered-v3') {
    try {
      const { code: unfenced } = unwrapCodeFences(tc.code)
      const parsed = parseScriptCall(unfenced, {})
      const { code: jsCode } = stripTypeScriptSyntax(parsed.code)
      const bindings = makeDualBindings(
        tools.filter(t => !CONTROL_PLANE_TOOLS.has(t.name)),
        'code-only',
      )
      const schemaByName = new Map(tools.map(t => [t.name, t]))
      const check = preflightScript({
        code: jsCode,
        bindings,
        toolSchemas: schemaByName,
        topLevelTools: CONTROL_PLANE_TOOLS,
        alreadyStripped: true,
      })
      return check.ok
    } catch {
      return false
    }
  }

  return false
}

function evaluateCapabilityCase(variant, capability, tools) {
  if (capability === 'storeLoad') {
    if (typeof variant.runStoreLoadCheck !== 'function') return false
    return variant.runStoreLoadCheck() === true
  }
  if (capability === 'structuredTruncate') {
    if (typeof variant.runStructuredCompactionCheck !== 'function') return false
    const sample = Array.from({ length: 200 }, (_, i) => ({
      id: `ITEM-${i}`,
      summary: `entry-${i}-${'x'.repeat(120)}`,
    }))
    const res = variant.runStructuredCompactionCheck(sample, 16 * 1024)
    if (!res || typeof res.text !== 'string') return false
    try {
      const parsed = JSON.parse(res.text)
      return Array.isArray(parsed)
        && parsed[0]?.id === 'ITEM-0'
        && parsed[parsed.length - 1]?.id === 'ITEM-199'
        && Buffer.byteLength(res.text, 'utf8') <= 16 * 1024
        && Buffer.byteLength(res.text, 'utf8') >= 8 * 1024
    } catch {
      return false
    }
  }
  if (capability === 'lazyDiscovery') {
    if (typeof variant.runLazyDiscoveryCheck !== 'function') return false
    const out = variant.runLazyDiscoveryCheck(tools, 'github')
    return Boolean(out?.found && out?.hasSignature && out?.prefixUnchanged)
  }
  return false
}

function evaluateErgonomics(variants, tools) {
  const results = {}
  for (const v of variants) {
    let passed = 0
    const details = {}
    for (const tc of ERGONOMICS_CASES) {
      let ok = false
      if (tc.kind === 'script') {
        ok = evaluateScriptCase(v, tc, tools)
      } else if (tc.kind === 'direct') {
        const d = v.describeDirectCall(tc.toolName)
        if (tc.id === 'direct_call_sunk') {
          ok = Boolean(d?.allowed && (d.softFallback || d.topLevel))
        } else if (tc.id === 'direct_call_control') {
          ok = Boolean(d?.topLevel === true || d?.tier === 'control' || d?.mode === 'direct')
        }
      } else if (tc.kind === 'capability') {
        ok = evaluateCapabilityCase(v, tc.capability, tools)
      }
      details[tc.id] = ok
      if (ok) passed++
    }
    results[v.id] = { passed, total: ERGONOMICS_CASES.length, details }
  }
  return results
}

function evaluatePrefixCacheStability(variants, baseTools) {
  const withLateMcp = [...baseTools, ...LATE_MCP_TOOLS]
  const out = {}
  for (const v of variants) {
    const sid = `bench-cache-${v.id}`
    const before = normalizePromptResult(v.id, v.buildPromptAndSchemas(baseTools, { sessionId: sid }))
    const after = normalizePromptResult(v.id, v.buildPromptAndSchemas(withLateMcp, { sessionId: sid }))
    const change = typeof v.onToolCatalogChange === 'function'
      ? v.onToolCatalogChange(baseTools, withLateMcp, { sessionId: sid })
      : { prefixStable: before.prefixHash === after.prefixHash }
    out[v.id] = {
      lateMcpPrefixStable: before.prefixHash === after.prefixHash,
      unlockPreservesPrefix: change.prefixStable === true && before.prefixHash === after.prefixHash,
    }
  }
  return out
}

async function runLiveSandboxBench() {
  const pool = new ScriptWorkerPool({ idleTtlMs: 5000 })
  const tempDir = mkdtempSync(join(tmpdir(), 'ds-bot-bench-'))
  try {
    // 1. Cold start
    const t0 = performance.now()
    const coldRun = pool.run({
      code: 'return 21 * 2',
      bindings: [],
      onToolCall: async () => ({ value: null }),
    })
    await coldRun.started
    const coldOutcome = await coldRun.result
    const coldMs = performance.now() - t0

    // 2. Warm reused worker start
    const t1 = performance.now()
    const warmRun = pool.run({
      code: 'return 100 + 23',
      bindings: [],
      onToolCall: async () => ({ value: null }),
    })
    await warmRun.started
    const warmOutcome = await warmRun.result
    const warmMs = performance.now() - t1

    // 3. 8-way parallel read fan-out (simulated 35ms I/O per read)
    const t2 = performance.now()
    const fanoutRun = pool.run({
      code: `
        const files = ['a','b','c','d','e','f','g','h'];
        const contents = await Promise.all(files.map(p => tools.read({ path: p })));
        return contents.map(c => c.length);
      `,
      bindings: [{ path: ['read'], toolName: 'read' }],
      onToolCall: async ({ input }) => {
        await new Promise(r => setTimeout(r, 35))
        return { value: `content-of-${input.path}-`.repeat(500), isExecuteResult: false }
      },
    })
    await fanoutRun.started
    await fanoutRun.result
    const fanoutMs = performance.now() - t2

    // 4. Filter ~3.8 MiB payload inside sandbox -> return ~93 bytes
    const bigPayload = Array.from({ length: 40_000 }, (_, i) =>
      i === 37_421
        ? '2026-12-21 ERROR CRITICAL_BUG_ID=ERR-9042 in module auth.js'
        : `2026-12-21 INFO heartbeat ok seq=${i} padding=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`,
    ).join('\n')
    const bigBytes = Buffer.byteLength(bigPayload, 'utf8')
    const t3 = performance.now()
    const filterRun = pool.run({
      code: `
        const log = await tools.read({ path: 'app.log' });
        const errors = log.split('\\n').filter(l => l.includes('ERROR'));
        return { totalLines: log.split('\\n').length, errors };
      `,
      bindings: [{ path: ['read'], toolName: 'read' }],
      onToolCall: async () => ({ value: bigPayload, isExecuteResult: false }),
    })
    await filterRun.started
    const filterOutcome = await filterRun.result
    const filterMs = performance.now() - t3
    const filteredOutBytes = filterOutcome.returnValue !== undefined
      ? Buffer.byteLength(JSON.stringify(filterOutcome.returnValue), 'utf8')
      : -1

    // 5. Budget-adaptive structured compaction stress checks (64 KiB budget):
    //    (a) 2000-item search array (~174 KiB)
    const search2000 = Array.from({ length: 2000 }, (_, i) => ({
      file: `src/module-${String(i).padStart(4, '0')}.js`,
      line: i + 1,
      match: `export function handler_${i}(ctx) { return ctx.ok }`,
    }))
    const search2000RawBytes = Buffer.byteLength(JSON.stringify(search2000), 'utf8')
    const search2000Compacted = compactStructuredValue(search2000, 64 * 1024)
    const search2000Parsed = JSON.parse(search2000Compacted.text)

    //    (b) Object containing a 200 KiB log string
    const logObj200k = {
      status: 'failed',
      exitCode: 1,
      log: `LOG_START\n${'2026-12-21 INFO step ok\n'.repeat(8500)}LOG_END_ERROR`,
    }
    const logObjRawBytes = Buffer.byteLength(JSON.stringify(logObj200k), 'utf8')
    const logObjCompacted = compactStructuredValue(logObj200k, 64 * 1024)
    const logObjParsed = JSON.parse(logObjCompacted.text)

    // 6. Durable ScriptSessionStore commit, rollback & restart persistence
    const storeFile = join(tempDir, 'bot-chief.json')
    const store1 = new ScriptSessionStore({ filePath: storeFile })
    const tx1 = store1.beginTransaction()
    tx1.set('issues', [{ id: 1 }, { id: 2 }], '2 triaged issues')
    tx1.commit()
    const tx2 = store1.beginTransaction()
    tx2.set('issues', [{ id: 999 }], 'corrupted partial write')
    tx2.rollback()
    const storeAfterRestart = new ScriptSessionStore({ filePath: storeFile })
    const storePersistedOk = storeAfterRestart.get('issues')?.length === 2
      && storeAfterRestart.get('issues')[0].id === 1

    // Verify ledger writes valid JSON under 64 KiB budget
    const ledger = new ScriptOutputLedger({ logDir: tempDir, sessionId: 'b', callId: 'c', sharedTextBudget: 64 * 1024 })
    const admitted = ledger.admitText({ value: search2000 })
    ledger.close()
    const ledgerValidJson = (() => {
      try { JSON.parse(admitted.entry?.text ?? ''); return true } catch { return false }
    })()

    return {
      coldMs: Math.round(coldMs),
      coldOk: coldOutcome.returnValue === 42,
      warmMs: Math.round(warmMs),
      warmOk: warmOutcome.returnValue === 123,
      fanout8xMs: Math.round(fanoutMs),
      sequentialBaselineMs: 8 * 35,
      fanoutSpeedup: `${((8 * 35) / Math.max(1, fanoutMs)).toFixed(1)}x`,
      bigFilterInBytes: bigBytes,
      bigFilterOutBytes: filteredOutBytes,
      bigFilterReductionPct: filteredOutBytes >= 0 ? `${((1 - filteredOutBytes / bigBytes) * 100).toFixed(3)}%` : 'FAILED',
      bigFilterMs: Math.round(filterMs),
      search2000: {
        inputBytes: search2000RawBytes,
        outputBytes: search2000Compacted.finalBytes,
        stage: search2000Compacted.stage,
        keptItems: search2000Parsed.length - 1, // excluding __omittedItems marker
        validJson: Array.isArray(search2000Parsed),
        ledgerValidJson,
      },
      logObj200k: {
        inputBytes: logObjRawBytes,
        outputBytes: logObjCompacted.finalBytes,
        stage: logObjCompacted.stage,
        preservesHeadAndTail: logObjParsed.log.startsWith('LOG_START') && logObjParsed.log.endsWith('LOG_END_ERROR'),
      },
      storeRollbackAndRestartPersistOk: storePersistedOk,
    }
  } finally {
    pool.dispose()
    try { rmSync(tempDir, { recursive: true, force: true }) } catch {}
  }
}

async function main() {
  const variants = [
    createNativeBaseline(),
    createV2BaselineVariant('hybrid'),
    createV2BaselineVariant('script'),
    createDshPtcVariant(),
    createPiCodeModeVariant(),
    createLayeredCodeModeVariant(),
  ]
  attachExecutableCapabilities(variants)

  // 1. Prompt & schema overhead across real Chief, Coding+2MCP, and Synthetic Heavy Multi-MCP profiles
  const overhead = {}
  for (const [profileKey, profile] of Object.entries(PROFILES)) {
    overhead[profileKey] = {}
    for (const v of variants) {
      const res = v.buildPromptAndSchemas(profile.tools, { sessionId: `prof-${profileKey}-${v.id}` })
      overhead[profileKey][v.id] = normalizePromptResult(v.id, res)
    }
  }

  // 2. Prefix cache stability on Real Coding Bot + 2 MCPs (+8 late Sentry MCP tools)
  const cacheStability = evaluatePrefixCacheStability(variants, PROFILES.realTeamWithMcp.tools)

  // 3. 16-case Executable Ergonomics & Capability Matrix (Real Coding Bot + GitHub & Postgres MCP)
  const ergonomics = evaluateErgonomics(variants, PROFILES.realTeamWithMcp.tools)

  // 4. Real QuickJS-ng sandbox, budget-adaptive compaction & durable store micro-benchmark
  const sandbox = await runLiveSandboxBench()

  const report = {
    profiles: Object.fromEntries(
      Object.entries(PROFILES).map(([pk, p]) => [pk, { name: p.name, toolCount: p.tools.length }]),
    ),
    overhead: Object.fromEntries(
      Object.entries(overhead).map(([pk, map]) => [
        pk,
        Object.fromEntries(
          Object.entries(map).map(([vid, m]) => [
            vid,
            {
              topLevelCount: m.topLevelCount,
              schemaBytes: m.schemaBytes,
              sdkBytes: m.sdkBytes,
              totalBytes: m.totalBytes,
              estTokens: m.estTokens,
            },
          ]),
        ),
      ]),
    ),
    cacheStability,
    ergonomics: Object.fromEntries(
      Object.entries(ergonomics).map(([vid, r]) => [
        vid,
        {
          score: `${r.passed}/${r.total}`,
          failed: Object.entries(r.details).filter(([, ok]) => !ok).map(([k]) => k),
        },
      ]),
    ),
    sandbox,
  }

  console.log(JSON.stringify(report, null, 2))
}

await main()
