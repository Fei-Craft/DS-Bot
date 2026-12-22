import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { compactToolSchema, inlineToolSchemaRefs, plainToolSchema } from '../src/host/tool-schema.js'
import { orderToolsByStability, stabilityBucketOf } from '../src/host/tool-bucket-order.js'
import { DEEP_VIEW_COMPONENT_SPECS, deepViewErrorHint, showViewDescription, showViewParameters } from '../src/deep-view/tool-schema.js'

describe('compactToolSchema (lossless schema normalization)', () => {
  test('strips schema-meta keys, key-duplicate titles, empty required arrays, and excess whitespace while preserving all semantics', () => {
    const raw = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $id: 'urn:test:schema',
      $comment: 'internal generator note',
      type: 'object',
      properties: {
        sort_order: {
          type: 'string',
          title: 'Sort Order',
          enum: ['ASC', 'DESC'],
          description: '  Order   direction.\n\n  Defaults to DESC.  ',
          default: 'DESC',
        },
        filePath: {
          type: 'string',
          title: 'filePath',
          description: '   ',
        },
        query: {
          type: 'string',
          title: 'JQL Filter Expression',
          description: 'Search query',
          examples: ['project = APP'],
        },
        nested: {
          type: 'object',
          properties: {
            item_id: { type: 'integer', title: 'Item Id' },
          },
          required: [],
        },
      },
      required: ['sort_order'],
    }
    const compacted = compactToolSchema(raw)
    assert.equal(compacted.$schema, undefined)
    assert.equal(compacted.$id, undefined)
    assert.equal(compacted.$comment, undefined)
    // Duplicate titles stripped; informative title kept.
    assert.equal(compacted.properties.sort_order.title, undefined)
    assert.equal(compacted.properties.filePath.title, undefined)
    assert.equal(compacted.properties.query.title, 'JQL Filter Expression')
    assert.deepEqual(compacted.properties.query.examples, ['project = APP'])
    // Descriptions cleaned or removed when empty.
    assert.equal(compacted.properties.sort_order.description, 'Order   direction.\n\n  Defaults to DESC.')
    assert.equal(compacted.properties.filePath.description, undefined)
    // Empty required array removed; non-empty preserved.
    assert.equal(compacted.properties.nested.required, undefined)
    assert.deepEqual(compacted.required, ['sort_order'])
    assert.equal(compacted.properties.nested.properties.item_id.title, undefined)
    // Input is never mutated.
    assert.equal(raw.$schema, 'https://json-schema.org/draft/2020-12/schema')
    assert.equal(raw.properties.sort_order.title, 'Sort Order')
  })

  test('returns identical reference when schema is already compact', () => {
    const clean = {
      type: 'object',
      properties: { name: { type: 'string', description: 'Exact Bot name' } },
      required: ['name'],
    }
    assert.equal(compactToolSchema(clean), clean)
    assert.equal(compactToolSchema(inlineToolSchemaRefs(clean)), clean)
    assert.deepEqual(compactToolSchema(plainToolSchema(clean)), clean)
  })
})

describe('orderToolsByStability (cross-Bot prefix cache sharing)', () => {
  const teamToolNames = new Set(['list_bots', 'delegate_work', 'ask_user', 'show_view', 'read_own_chat', 'create_bot'])
  const mainToolNames = new Set(['create_bot', 'stop_bot', 'create_group', 'delete_group'])

  test('places universal base tools before team tools, role tools, and per-Bot MCP/plugin tail tools', () => {
    const botA = [
      { name: 'mcp__airtable__list_records' },
      { name: 'show_view' },
      { name: 'read' },
      { name: 'browser_open' },
      { name: 'list_bots' },
      { name: 'bash' },
      { name: 'mcp__github__create_issue' },
      { name: 'run_code' },
    ]
    const botB = [
      { name: 'show_view' },
      { name: 'read' },
      { name: 'list_bots' },
      { name: 'bash' },
      { name: 'mcp__notion__search' },
      { name: 'run_code' },
      { name: 'create_bot' },
    ]
    const orderedA = orderToolsByStability(botA, { teamToolNames, mainToolNames }).map(t => t.name)
    const orderedB = orderToolsByStability(botB, { teamToolNames, mainToolNames }).map(t => t.name)

    assert.deepEqual(orderedA, [
      'bash', 'read',
      'list_bots', 'run_code', 'show_view',
      'browser_open', 'mcp__airtable__list_records', 'mcp__github__create_issue',
    ])
    assert.deepEqual(orderedB, [
      'bash', 'read',
      'list_bots', 'run_code', 'show_view',
      'create_bot',
      'mcp__notion__search',
    ])
    // Both Bots share an identical 5-tool prefix despite Bot A having mcp__airtable__* (alphabetically ahead of `bash`!).
    assert.deepEqual(orderedA.slice(0, 5), orderedB.slice(0, 5))
    assert.equal(stabilityBucketOf('mcp__alpha__z', { teamToolNames, mainToolNames }), 3)
    // Optional / capability-pack tools without known prefixes also land in tail bucket 3.
    assert.equal(stabilityBucketOf('cua', { teamToolNames, mainToolNames }), 3)
    assert.equal(stabilityBucketOf('document_render', { teamToolNames, mainToolNames }), 3)
    assert.equal(stabilityBucketOf('read', { teamToolNames, mainToolNames }), 0)
  })
})

describe('show_view compact schema & self-correcting error reference', () => {
  test('keeps show_view schema concise while exposing full component specs on validation error', () => {
    const schemaBytes = JSON.stringify(showViewParameters).length + showViewDescription().length
    assert.ok(schemaBytes < 1_800, `expected concise show_view schema (<1800 chars), got ${schemaBytes}`)
    assert.ok(DEEP_VIEW_COMPONENT_SPECS.chart.includes('waterfall'))
    assert.ok(DEEP_VIEW_COMPONENT_SPECS.formula.includes('clamp'))

    const hint = deepViewErrorHint('chart requires categories and series', {
      type: 'stack',
      children: [{ type: 'chart', kind: 'line' }, { type: 'metric', label: 'A', value: { '=': '1+1' } }],
    })
    assert.ok(hint.includes('Component spec reference:'))
    assert.ok(hint.includes('chart: { type: "chart"'))
    assert.ok(hint.includes('metric: { type: "metric"'))
    assert.ok(hint.includes('Formulas ({ "=": "expr" }'))

    // Complex view with >4 earlier component types: failing component named in error MUST still appear!
    const deepHint = deepViewErrorHint('chart requires categories and series', {
      type: 'stack',
      children: [
        { type: 'row', children: [{ type: 'text', text: 'hi' }, { type: 'badge', label: 'ok' }] },
        { type: 'callout', text: 'note' },
        { type: 'metric', label: 'M', value: 1 },
        { type: 'chart', kind: 'line' },
      ],
    })
    assert.ok(deepHint.includes('chart: { type: "chart"'), 'failing component named in error must be prioritized over earlier containers')
  })

  test('compactToolSchema preserves multiline Markdown and indented code examples verbatim', () => {
    const multilineDesc = 'Configure query:\n```yaml\nfilter:\n  status: open\n  limit: 10\n```\n- Keep indentation'
    const out = compactToolSchema({
      type: 'object',
      properties: {
        query: { type: 'string', description: multilineDesc },
        simple: { type: 'string', description: '  Single   line   prose  ' },
      },
    })
    assert.equal(out.properties.query.description, multilineDesc)
    assert.equal(out.properties.simple.description, 'Single line prose')
  })
})
