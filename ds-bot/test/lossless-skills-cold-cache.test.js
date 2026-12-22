import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as jsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import {
  collapseRepeatedLines,
  compactPrettyJson,
  installToolResultNormalizer,
  normalizeToolResultContent,
  stripAnsiAndProgress,
} from '../src/host/tool-result-normalize.js'
import {
  buildSkillCatalogDiffText,
  compactSkillCatalogMessage,
  installSkillCatalogDiff,
} from '../src/host/skill-catalog-diff.js'
import {
  compactColdCacheSurface,
  planColdCacheCompaction,
} from '../src/host/cold-cache-compactor.js'

function createFakeSession({ cwd = '/repo' } = {}) {
  const events = []
  const surface = { nodes: [] }
  const session = {
    id: 'sess-1',
    baseSeq: 0,
    get seq() { return events.length },
    header: { cwd },
    requestHeader: () => ({ cwd }),
    surface,
    eventAt(seq) { return events[seq] },
    deriveEventMessage(event) {
      if (event.type === 'user/message') return event.data
      if (event.type === 'tool/result' || event.type === 'assistant/message' || event.type === 'system/message') {
        return event.data?.message
      }
      return undefined
    },
    append(type, data, meta = {}) {
      const seq = events.length
      const event = { seq, type, data, time: 1_700_000_000_000 + seq * 1_000, ...meta }
      events.push(event)
      if (meta.surfaceOp === 'append') {
        surface.nodes.push(seq)
      } else if (meta.surfaceOp && meta.surfaceOp.op === 'replace') {
        const startIdx = surface.nodes.indexOf(meta.surfaceOp.startSeq)
        const endIdx = surface.nodes.indexOf(meta.surfaceOp.endSeq)
        assert.notEqual(startIdx, -1, `startSeq ${meta.surfaceOp.startSeq} not on surface`)
        assert.notEqual(endIdx, -1, `endSeq ${meta.surfaceOp.endSeq} not on surface`)
        surface.nodes.splice(startIdx, endIdx - startIdx + 1, seq)
      }
      return event
    },
  }
  return { session, events }
}

describe('tool-result-normalize (lossless ingestion)', () => {
  test('strips ANSI escapes and resolves carriage-return progress overwrites', () => {
    const raw = [
      '\x1b[32mPASS\x1b[0m suite-a',
      'Downloading 10%\rDownloading 45%\rDownloading 100% done',
      'Plain line\r\nNext line',
    ].join('\n')
    const cleaned = stripAnsiAndProgress(raw)
    assert.equal(cleaned, 'PASS suite-a\nDownloading 100% done\nPlain line\nNext line')
  })

  test('collapses consecutive identical log lines and excessive blank floods', () => {
    const raw = [
      'start',
      ...Array.from({ length: 12 }, () => 'WARN: retrying connection'),
      'done',
      '', '', '', '', '', '', '',
      'tail',
    ].join('\n')
    const collapsed = collapseRepeatedLines(raw)
    assert.ok(collapsed.includes('WARN: retrying connection\n[... repeated 11 more times ...]'))
    assert.ok(collapsed.includes('done\n\n\ntail'))
  })

  test('preserves raw bare carriage returns that are not terminal progress bars', () => {
    const rawData = `${'A'.repeat(100)}\rB`
    assert.equal(stripAnsiAndProgress(rawData), rawData)
    // Shared-prefix CR-delimited records (e.g. URLs/CSV/dates) must NOT be collapsed without progress indicators.
    const crUrls = 'https://example.com/1\rhttps://example.com/2\rhttps://example.com/3'
    assert.equal(stripAnsiAndProgress(crUrls), crUrls)
    // Multi-frame progress updates (with % or ANSI erase) still collapse to final frame.
    const progress = 'Downloading 10%\rDownloading 50%\rDownloading 100%'
    assert.equal(stripAnsiAndProgress(progress), 'Downloading 100%')
    const ansiErase = '\x1b[2K\rStep 1\r\x1b[2K\rDone'
    assert.equal(stripAnsiAndProgress(ansiErase), 'Done')
  })

  test('compacts pretty-printed JSON losslessly while preserving 64-bit snowflake integers', () => {
    const payload = {
      items: Array.from({ length: 10 }, (_, i) => ({
        id: i + 1,
        title: `Issue number ${i + 1}`,
        labels: ['bug', 'triage'],
        nested: { author: 'alice', state: 'open' },
      })),
    }
    const pretty = JSON.stringify(payload, null, 2)
    const compact = compactPrettyJson(pretty)
    assert.ok(compact !== null)
    assert.deepEqual(JSON.parse(compact), payload)
    assert.ok(compact.length < pretty.length * 0.85)

    // Large integer snowflake (>15 digits) must NOT be round-tripped through JSON.parse.
    const withSnowflake = JSON.stringify({
      padding: Array.from({ length: 12 }, (_, i) => ({ key: `k${i}`, val: `value-${i}` })),
      tweetId: 1234567890123456789,
    }, null, 2).replace('1234567890123456800', '1234567890123456789')
    assert.equal(compactPrettyJson(withSnowflake), null)
  })

  test('never mutates exact-text tools like read, skill, or read_own_chat', () => {
    const pretty = JSON.stringify({ items: Array.from({ length: 10 }, (_, i) => ({ a: i, b: 'text' })) }, null, 2)
    assert.equal(normalizeToolResultContent('read', [{ type: 'text', text: pretty }]), null)
    assert.equal(normalizeToolResultContent('skill', [{ type: 'text', text: pretty }]), null)
    assert.equal(normalizeToolResultContent('read_own_chat', [{ type: 'text', text: pretty }]), null)
    // MCP tools DO get compacted cleanly.
    const mcp = normalizeToolResultContent('mcp__github__list_issues', [{ type: 'text', text: pretty }])
    assert.ok(mcp !== null && mcp[0].text.length < pretty.length * 0.85)
  })

  test('post-execute hook cleans Bot shell and MCP outputs while skipping local agents and nested PTC calls', async () => {
    let listener
    const rt = {
      ctx: { on(event, fn) { if (event === 'tools/post-execute') listener = fn; return () => {} } },
      isBotSession: id => id === 'bot-1',
      contextRuntime: { isLocal: () => false },
    }
    installToolResultNormalizer(rt)
    assert.equal(typeof listener, 'function')

    const noisy = Array.from({ length: 20 }, () => '\x1b[33mCompiling module...\x1b[0m').join('\n')
    const res = await listener(
      { name: 'bash', agent: { session: { id: 'bot-1' } } },
      { isError: false, content: [{ type: 'text', text: noisy }] },
      async () => ({ kind: 'accept' }),
    )
    assert.equal(res.kind, 'accept')
    assert.ok(Array.isArray(res.content))
    assert.ok(res.content[0].text.includes('repeated 19 more times'))
    assert.ok(!res.content[0].text.includes('\x1b['))

    // Nested PTC calls are skipped.
    const nested = await listener(
      { name: 'bash', parent: { callId: 'c0' }, agent: { session: { id: 'bot-1' } } },
      { isError: false, content: [{ type: 'text', text: noisy }] },
      async () => ({ kind: 'accept' }),
    )
    assert.equal(nested.content, undefined)
  })
})

describe('skill-catalog-diff (incremental updates)', () => {
  const baseEntries = Array.from({ length: 15 }, (_, i) => ({
    name: `skill-${i}`,
    description: `Detailed instructions for workflow ${i} covering diagnostics and verification steps.`,
  }))

  test('rewrites full replacement catalog update into compact lossless diff while keeping full source.entries', () => {
    const nextEntries = [
      ...baseEntries.filter(e => e.name !== 'skill-2'),
      { name: 'new-pack-skill', description: 'Handles special pack workflow.' },
    ]
    const fullText = [
      '<system-reminder>',
      'The available skill catalog changed. This complete catalog replaces every earlier available-skills list in this session:',
      '<available_skills>',
      ...nextEntries.map(e => `- \`${e.name}\`: ${e.description}`),
      '</available_skills>',
      '</system-reminder>',
    ].join('\n')
    const msg = createUserMessage({
      content: [{ type: 'text', text: fullText }],
      source: { kind: 'skill-catalog', form: 'catalog', update: true, entries: nextEntries },
    })

    const compacted = compactSkillCatalogMessage(msg, baseEntries)
    assert.ok(compacted !== null)
    assert.equal(compacted.source.compactDiff, true)
    assert.deepEqual(compacted.source.entries, nextEntries)
    assert.ok(compacted.content[0].text.includes('`new-pack-skill`'))
    assert.ok(compacted.content[0].text.includes('`skill-2`'))
    assert.ok(!compacted.content[0].text.includes('`skill-14`'))
    assert.ok(compacted.content[0].text.length < fullText.length * 0.4)
  })

  test('keeps full catalog when incomplete or when no prior baseline exists', () => {
    assert.equal(buildSkillCatalogDiffText([], baseEntries), null)
    assert.equal(buildSkillCatalogDiffText(baseEntries, baseEntries, { incomplete: true }), null)
  })

  test('pre-step hook compacts skill-catalog update when session has prior visible catalog', async () => {
    const { session } = createFakeSession()
    session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'initial catalog' }],
      source: { kind: 'skill-catalog', form: 'catalog', entries: baseEntries },
    }), { surfaceOp: 'append' })

    let listener
    const rt = {
      ctx: { on(event, fn) { if (event === 'agent/pre-step') listener = fn; return () => {} } },
      isBotSession: id => id === session.id,
      contextRuntime: { isLocal: () => false },
    }
    installSkillCatalogDiff(rt)

    const nextEntries = [...baseEntries, { name: 'extra-skill', description: 'Extra workflow.' }]
    const fullText = nextEntries.map(e => `- \`${e.name}\`: ${e.description}`).join('\n')
    const updateMsg = createUserMessage({
      content: [{ type: 'text', text: fullText }],
      source: { kind: 'skill-catalog', form: 'catalog', update: true, entries: nextEntries },
    })

    const decision = await listener(
      { agent: { id: session.id, session }, signal: new AbortController().signal },
      async () => ({ kind: 'allow', messages: [updateMsg] }),
    )
    assert.equal(decision.messages.length, 1)
    assert.equal(decision.messages[0].source.compactDiff, true)
    assert.deepEqual(decision.messages[0].source.entries, nextEntries)
    assert.ok(decision.messages[0].content[0].text.includes('`extra-skill`'))
  })

  test('refuses to emit compactDiff when no complete baseline catalog remains on surface, and self-heals orphaned compactDiff', async () => {
    const { session } = createFakeSession()
    session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
    // Simulate post-compaction surface where baseline catalog was shadowed and only a compactDiff remains.
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '<system-reminder>\nAdded skills:\n- `s3`: Three\n</system-reminder>' }],
      source: { kind: 'skill-catalog', form: 'catalog', update: true, compactDiff: true, entries: baseEntries },
    }), { surfaceOp: 'append' })

    let listener
    const rt = {
      ctx: { on(event, fn) { if (event === 'agent/pre-step') listener = fn; return () => {} } },
      isBotSession: id => id === session.id,
      contextRuntime: { isLocal: () => false },
    }
    installSkillCatalogDiff(rt)

    // Case 1: Incoming full replacement catalog must NOT be collapsed to a diff when no baseline exists.
    const nextEntries = [...baseEntries, { name: 'extra-skill', description: 'Extra workflow.' }]
    const fullText = nextEntries.map(e => `- \`${e.name}\`: ${e.description}`).join('\n')
    const updateMsg = createUserMessage({
      content: [{ type: 'text', text: fullText }],
      source: { kind: 'skill-catalog', form: 'catalog', update: true, entries: nextEntries },
    })
    const decisionUpdate = await listener(
      { agent: { id: session.id, session }, signal: new AbortController().signal },
      async () => ({ kind: 'allow', messages: [updateMsg] }),
    )
    assert.equal(decisionUpdate.messages[0].source.compactDiff, undefined)
    assert.equal(decisionUpdate.messages[0].content[0].text, fullText)

    // Case 2: No incoming update and decision omits `messages` array -> hook still self-heals by restoring full baseline text.
    const decisionHeal = await listener(
      { agent: { id: session.id, session }, signal: new AbortController().signal },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(decisionHeal.messages.length, 1)
    assert.equal(decisionHeal.messages[0].source.kind, 'skill-catalog')
    assert.equal(decisionHeal.messages[0].source.compactDiff, undefined)
    assert.equal(decisionHeal.messages[0].source.restoredBaseline, true)
    assert.deepEqual(decisionHeal.messages[0].source.entries, baseEntries)
    for (const entry of baseEntries) {
      assert.ok(decisionHeal.messages[0].content[0].text.includes(`\`${entry.name}\``))
    }

    // Case 3: A non-archived `incomplete: true` catalog after a baseline invalidates prior baseline.
    const { session: s2 } = createFakeSession()
    s2.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
    s2.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'full baseline' }],
      source: { kind: 'skill-catalog', form: 'catalog', entries: baseEntries },
    }), { surfaceOp: 'append' })
    s2.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'budget-truncated incomplete catalog' }],
      source: { kind: 'skill-catalog', form: 'catalog', update: true, incomplete: true, entries: baseEntries.slice(0, 1) },
    }), { surfaceOp: 'append' })
    const decisionAfterIncomplete = await listener(
      { agent: { id: s2.id, session: s2 }, signal: new AbortController().signal },
      async () => ({ kind: 'allow', messages: [updateMsg] }),
    )
    assert.equal(decisionAfterIncomplete.messages[0].source.compactDiff, undefined, 'must emit full catalog after an incomplete replacement')
  })
})

describe('cold-cache-compactor (lossless semantic archiving & dedup)', () => {
  test('archives stale skill content, folds superseded file reads, folds stale explore outputs, and protects recent 2 turns', () => {
    const { session, events } = createFakeSession({ cwd: '/repo' })
    session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'system prompt' }] } }, { surfaceOp: 'append' })

    // Turn 1 (old — eligible for cold-cache compaction)
    session.append('turn/start', { turn: 1 })
    const oldCatalogText = 'old catalog '.repeat(120)
    const oldCat = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: oldCatalogText }],
      source: { kind: 'skill-catalog', form: 'catalog', entries: [{ name: 'a', description: 'a' }] },
    }), { surfaceOp: 'append' })

    const skillBody = `<skill_content name="ds-bot-plugin-dev">\n${'Rule details. '.repeat(250)}\n</skill_content>`
    session.append('tool/call', { callId: 'call-skill-1', name: 'skill', arguments: JSON.stringify({ name: 'ds-bot-plugin-dev' }) })
    const skillRes = session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: 'call-skill-1', content: [{ type: 'text', text: skillBody }], isError: false }),
    }, { surfaceOp: 'append' })

    const oldFileContent = 'const x = 1;\n'.repeat(200)
    session.append('tool/call', { callId: 'call-read-1', name: 'read', arguments: JSON.stringify({ path: 'src/app.js' }) })
    const oldReadRes = session.append('tool/result', {
      turn: 1,
      step: 2,
      message: createToolResultMessage({ callId: 'call-read-1', content: [{ type: 'text', text: oldFileContent }], isError: false }),
    }, { surfaceOp: 'append' })

    const bigGrep = Array.from({ length: 120 }, (_, i) => `src/file-${i}.js:${i + 1}: const match = true`).join('\n')
    session.append('tool/call', { callId: 'call-grep-1', name: 'grep', arguments: JSON.stringify({ pattern: 'match' }) })
    const oldGrepRes = session.append('tool/result', {
      turn: 1,
      step: 3,
      message: createToolResultMessage({ callId: 'call-grep-1', content: [{ type: 'text', text: bigGrep }], isError: false }),
    }, { surfaceOp: 'append' })

    // Turn 2 (protected — immediately preceding turn)
    session.append('turn/start', { turn: 2 })
    // Newer complete skill catalog supersedes oldCat.
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'newer complete catalog' }],
      source: { kind: 'skill-catalog', form: 'catalog', update: true, entries: [{ name: 'a', description: 'a' }, { name: 'b', description: 'b' }] },
    }), { surfaceOp: 'append' })
    // Newer read of src/app.js supersedes call-read-1.
    session.append('tool/call', { callId: 'call-read-2', name: 'read', arguments: JSON.stringify({ path: '/repo/src/app.js' }) })
    const newReadRes = session.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({ callId: 'call-read-2', content: [{ type: 'text', text: `${oldFileContent}\n// updated` }], isError: false }),
    }, { surfaceOp: 'append' })

    // Turn 3 (current waking turn — protected)
    const turn3 = session.append('turn/start', { turn: 3 })

    const plan = planColdCacheCompaction(session, { beforeSeq: turn3.seq })
    assert.equal(plan.items.length, 4)
    assert.deepEqual(plan.items.map(i => i.reason), [
      'superseded-skill-catalog',
      'skill-result',
      'superseded-read',
      'stale-explore',
    ])
    assert.ok(plan.savedTokens > 2_000)

    const result = compactColdCacheSurface(session, { beforeSeq: turn3.seq, minSavingsTokens: 1_500 })
    assert.equal(result.replaced.length, 4)
    assert.ok(result.savedTokens > 2_000)

    // Protected Turn 2 read remains verbatim on the surface.
    assert.ok(session.surface.nodes.includes(newReadRes.seq))
    // Replaced Turn 1 nodes are shadowed on surface, while raw events stay intact in log.
    assert.ok(!session.surface.nodes.includes(oldCat.seq))
    assert.ok(!session.surface.nodes.includes(skillRes.seq))
    assert.ok(!session.surface.nodes.includes(oldReadRes.seq))
    assert.ok(!session.surface.nodes.includes(oldGrepRes.seq))
    assert.equal(events[oldReadRes.seq].data.message.content[0].text, oldFileContent)

    // Replacement messages carry exact lossless recall pointers.
    const surfaceTexts = session.surface.nodes.map(seq => session.deriveEventMessage(session.eventAt(seq))?.content?.[0]?.text ?? '')
    assert.ok(surfaceTexts.some(t => t.includes('Call skill("ds-bot-plugin-dev") to reload full instructions verbatim')))
    assert.ok(surfaceTexts.some(t => t.includes('Superseded read of src/app.js') && t.includes('call-read-1') && t.includes('call-read-2')))
    assert.ok(surfaceTexts.some(t => t.includes('archived from earlier grep') && t.includes('call-grep-1')))
    assert.ok(surfaceTexts.some(t => t.includes('Earlier skill catalog superseded')))
  })

  test('never archives a baseline full skill-catalog when only a compactDiff follows it', () => {
    const { session } = createFakeSession()
    session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
    session.append('turn/start', { turn: 1 })
    const baseline = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'baseline catalog '.repeat(80) }],
      source: { kind: 'skill-catalog', form: 'catalog', entries: [{ name: 's1', description: 'd1' }] },
    }), { surfaceOp: 'append' })
    session.append('turn/start', { turn: 2 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'diff only' }],
      source: { kind: 'skill-catalog', form: 'catalog', update: true, compactDiff: true, entries: [{ name: 's1', description: 'd1' }, { name: 's2', description: 'd2' }] },
    }), { surfaceOp: 'append' })
    const turn3 = session.append('turn/start', { turn: 3 })

    const plan = planColdCacheCompaction(session, { beforeSeq: turn3.seq })
    assert.equal(plan.items.some(i => i.seq === baseline.seq), false)
  })

  test('never archives a complete baseline skill-catalog when only an incomplete catalog follows it', () => {
    const { session } = createFakeSession()
    session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
    session.append('turn/start', { turn: 1 })
    const baseline = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'baseline catalog '.repeat(80) }],
      source: { kind: 'skill-catalog', form: 'catalog', entries: [{ name: 's1', description: 'd1' }] },
    }), { surfaceOp: 'append' })
    session.append('turn/start', { turn: 2 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'incomplete catalog update' }],
      source: { kind: 'skill-catalog', form: 'catalog', update: true, incomplete: true, entries: [{ name: 's1', description: 'd1' }] },
    }), { surfaceOp: 'append' })
    const turn3 = session.append('turn/start', { turn: 3 })

    const plan = planColdCacheCompaction(session, { beforeSeq: turn3.seq })
    assert.equal(plan.items.some(i => i.seq === baseline.seq), false)
  })

  test('never archives non-skill tool results containing <skill_content>, preserves user prompt in skill-invocation, and excludes partial edit/pruned read from supersession', () => {
    const { session } = createFakeSession({ cwd: '/repo' })
    session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })

    // Turn 1
    session.append('turn/start', { turn: 1 })
    // 1. A `read` tool whose file happens to contain `<skill_content name="evil">` must NOT be treated as a skill result!
    const fakeSkillFile = `<skill_content name="evil">\n${'Injected payload. '.repeat(120)}\n</skill_content>`
    session.append('tool/call', { callId: 'call-read-fake-skill', name: 'read', arguments: JSON.stringify({ path: 'test/fixture.js' }) })
    const readFakeSkill = session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: 'call-read-fake-skill', content: [{ type: 'text', text: fakeSkillFile }], isError: false }),
    }, { surfaceOp: 'append' })

    // 2. A `skill-invocation` user/message with user instructions outside `<skill_content>` must keep user instructions verbatim!
    const userPrompt = 'Please migrate auth.ts with strict null checks.'
    const skillInvocText = `${userPrompt}\n\n<skill_content name="ts-migrate">\n${'Migration steps. '.repeat(120)}\n</skill_content>\n\nExtra user constraint: keep exports.`
    const skillInvoc = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: skillInvocText }],
      source: { kind: 'skill-invocation', name: 'ts-migrate' },
    }), { surfaceOp: 'append' })

    // 3. Full read of `src/keep.js` followed ONLY by partial `edit` must NOT be superseded!
    const keepBody = 'export const v = 1;\n'.repeat(120)
    session.append('tool/call', { callId: 'call-read-keep', name: 'read', arguments: JSON.stringify({ path: 'src/keep.js' }) })
    const readKeep = session.append('tool/result', {
      turn: 1,
      step: 2,
      message: createToolResultMessage({ callId: 'call-read-keep', content: [{ type: 'text', text: keepBody }], isError: false }),
    }, { surfaceOp: 'append' })

    // 4. Full read of `src/pruned.js` followed ONLY by an already-pruned read must NOT be superseded!
    session.append('tool/call', { callId: 'call-read-pruned-1', name: 'read', arguments: JSON.stringify({ path: 'src/pruned.js' }) })
    const readPruned1 = session.append('tool/result', {
      turn: 1,
      step: 3,
      message: createToolResultMessage({ callId: 'call-read-pruned-1', content: [{ type: 'text', text: keepBody }], isError: false }),
    }, { surfaceOp: 'append' })

    // 5. Chained reads of `src/chain.js` (read1 -> read2 -> read3): read1 must cite latest surviving `call-chain-3`!
    session.append('tool/call', { callId: 'call-chain-1', name: 'read', arguments: JSON.stringify({ path: 'src/chain.js' }) })
    const chain1 = session.append('tool/result', {
      turn: 1,
      step: 4,
      message: createToolResultMessage({ callId: 'call-chain-1', content: [{ type: 'text', text: keepBody }], isError: false }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', { callId: 'call-chain-2', name: 'read', arguments: JSON.stringify({ path: 'src/chain.js' }) })
    session.append('tool/result', {
      turn: 1,
      step: 5,
      message: createToolResultMessage({ callId: 'call-chain-2', content: [{ type: 'text', text: keepBody }], isError: false }),
    }, { surfaceOp: 'append' })

    // Turn 2 (protected)
    session.append('turn/start', { turn: 2 })
    session.append('tool/call', { callId: 'call-edit-keep', name: 'edit', arguments: JSON.stringify({ path: 'src/keep.js' }) })
    session.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({ callId: 'call-edit-keep', content: [{ type: 'text', text: 'Edited 1 line' }], isError: false }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', { callId: 'call-read-pruned-2', name: 'read', arguments: JSON.stringify({ path: 'src/pruned.js' }) })
    session.append('tool/result', {
      turn: 2,
      step: 2,
      message: createToolResultMessage({ callId: 'call-read-pruned-2', content: [{ type: 'text', text: 'head\n[... tool result middle pruned ...]\ntail' }], isError: false }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', { callId: 'call-chain-3', name: 'read', arguments: JSON.stringify({ path: 'src/chain.js' }) })
    session.append('tool/result', {
      turn: 2,
      step: 3,
      message: createToolResultMessage({ callId: 'call-chain-3', content: [{ type: 'text', text: `${keepBody}\n// v3` }], isError: false }),
    }, { surfaceOp: 'append' })

    const turn3 = session.append('turn/start', { turn: 3 })
    const plan = planColdCacheCompaction(session, { beforeSeq: turn3.seq })

    assert.equal(plan.items.some(i => i.seq === readFakeSkill.seq), false, 'non-skill read containing <skill_content> must never be archived')
    assert.equal(plan.items.some(i => i.seq === readKeep.seq), false, 'partial edit must not supersede prior full read')
    assert.equal(plan.items.some(i => i.seq === readPruned1.seq), false, 'pruned read must not supersede prior intact read')

    const invocItem = plan.items.find(i => i.seq === skillInvoc.seq)
    assert.ok(invocItem, 'skill-invocation block should be archived')
    assert.ok(invocItem.replacementText.includes(userPrompt), 'user prompt before <skill_content> must stay verbatim')
    assert.ok(invocItem.replacementText.includes('Extra user constraint: keep exports.'), 'user text after </skill_content> must stay verbatim')
    assert.ok(!invocItem.replacementText.includes('Migration steps.'))

    const chain1Item = plan.items.find(i => i.seq === chain1.seq)
    assert.ok(chain1Item, 'chain1 should be superseded')
    assert.ok(chain1Item.replacementText.includes('call-chain-3'), 'chained read must cite latest surviving superseder call-chain-3')
  })

  test('real pinned DSH Session + JSONL persistence + TokenMeter accepts compactColdCacheSurface replacements cleanly', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'dsb-cold-cache-real-'))
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(jsonlPersistence, { root: dir, compression: 'none' })
    await ctx.plugin(TokenMeter)
    const tokenMeter = ctx.get('tokenMeter')
    assert.ok(tokenMeter, 'TokenMeter service should be ready')
    t.after(async () => ctx.fiber.dispose())

    const session = ctx.sessions.create(SessionId('cold-cache-real-1'), {
      id: SessionId('cold-cache-real-1'),
      cwd: '/repo',
      meta: { cwd: '/repo' },
      provider: 'deepseek',
      model: 'deepseek-chat',
    })
    session.append('system/message', {
      message: { role: 'system', content: [{ type: 'text', text: 'You are a helpful Bot.' }] },
    }, { surfaceOp: 'append' })

    // Turn 1 (old)
    session.append('turn/start', { turn: 1 })
    const invocText = `Apply formatting.\n<skill_content name="fmt">\n${'Formatting rules. '.repeat(220)}\n</skill_content>`
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: invocText }],
      source: { kind: 'skill-invocation', name: 'fmt' },
    }), { surfaceOp: 'append' })

    const callId1 = ToolCallId('call-read-real-1')
    const callId2 = ToolCallId('call-read-real-2')
    const bigFile = 'const value = 42;\n'.repeat(220)
    session.append('tool/call', { turn: 1, step: 1, callId: callId1, name: 'read', arguments: JSON.stringify({ path: 'src/demo.js' }) })
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: callId1, content: [{ type: 'text', text: bigFile }], isError: false }),
    }, { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'stop' } })

    // Turn 2 (protected)
    session.append('turn/start', { turn: 2 })
    session.append('tool/call', { turn: 2, step: 1, callId: callId2, name: 'read', arguments: JSON.stringify({ path: '/repo/src/demo.js' }) })
    session.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({ callId: callId2, content: [{ type: 'text', text: `${bigFile}\n// v2` }], isError: false }),
    }, { surfaceOp: 'append' })
    session.append('turn/end', { turn: 2, reason: { kind: 'stop' } })

    // Turn 3 (open waking turn)
    const turn3 = session.append('turn/start', { turn: 3 })
    const tokensBefore = tokenMeter.measure(session).totalTokens

    const res = compactColdCacheSurface(session, {
      beforeSeq: turn3.seq,
      meter: tokenMeter,
      minSavingsTokens: 500,
    })
    assert.equal(res.replaced.length, 2)
    assert.ok(res.savedTokens > 500)

    const tokensAfter = tokenMeter.measure(session).totalTokens
    assert.ok(tokensAfter < tokensBefore, `expected real TokenMeter to drop (${tokensAfter} < ${tokensBefore})`)

    const derived = session.deriveMessages()
    assert.ok(derived.length >= 4)
    const texts = derived.map(m => (m.content ?? []).map(b => b.text ?? '').join(''))
    assert.ok(texts.some(txt => txt.includes('Apply formatting.') && txt.includes('Skill "fmt" archived')))
    assert.ok(texts.some(txt => txt.includes('Superseded read of src/demo.js') && txt.includes(callId2)))
  })
})
