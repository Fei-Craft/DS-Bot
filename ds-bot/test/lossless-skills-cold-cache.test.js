import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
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
})
