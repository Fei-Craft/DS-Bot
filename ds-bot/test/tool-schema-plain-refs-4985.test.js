import assert from 'node:assert/strict'
import { test } from 'node:test'
import { plainToolSchema } from '../src/host/tool-schema.js'
import { LoopbackMcp, META_LIST_TOOLS, flattenSchema } from '../src/host/local-agents/mcp.js'

const REF_DEF_KEYWORDS = ['$ref', '$defs', 'definitions', '$dynamicRef', '$recursiveRef', '$dynamicAnchor', '$recursiveAnchor']
const SCHEMA_MAP_KEYWORDS = ['properties', 'patternProperties', 'dependentSchemas']
const SCHEMA_UNION_KEYWORDS = ['oneOf', 'anyOf', 'allOf']
const SCHEMA_CHILD_KEYWORDS = [
  'items', 'prefixItems', 'additionalItems', 'additionalProperties',
  'unevaluatedProperties', 'unevaluatedItems', 'propertyNames', 'contentSchema',
  'contains', 'not', 'if', 'then', 'else',
]

function findSchemaRefKeywords(node, path = 'root', seen = new WeakSet()) {
  const found = []
  if (node === null || typeof node !== 'object' || Array.isArray(node) || seen.has(node)) return found
  seen.add(node)
  for (const key of REF_DEF_KEYWORDS) {
    if (Object.hasOwn(node, key)) found.push(`${path}.${key}`)
  }
  for (const key of SCHEMA_UNION_KEYWORDS) {
    if (Array.isArray(node[key])) {
      node[key].forEach((branch, i) => found.push(...findSchemaRefKeywords(branch, `${path}.${key}[${i}]`, seen)))
    }
  }
  for (const key of SCHEMA_MAP_KEYWORDS) {
    if (node[key] !== null && typeof node[key] === 'object' && !Array.isArray(node[key])) {
      for (const [prop, schema] of Object.entries(node[key])) {
        found.push(...findSchemaRefKeywords(schema, `${path}.${key}.${prop}`, seen))
      }
    }
  }
  if (node.dependencies !== null && typeof node.dependencies === 'object' && !Array.isArray(node.dependencies)) {
    for (const [prop, value] of Object.entries(node.dependencies)) {
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        found.push(...findSchemaRefKeywords(value, `${path}.dependencies.${prop}`, seen))
      }
    }
  }
  for (const key of SCHEMA_CHILD_KEYWORDS) {
    const value = node[key]
    if (Array.isArray(value)) {
      value.forEach((item, i) => found.push(...findSchemaRefKeywords(item, `${path}.${key}[${i}]`, seen)))
    } else if (value !== null && typeof value === 'object') {
      found.push(...findSchemaRefKeywords(value, `${path}.${key}`, seen))
    }
  }
  return found
}

function findArrayTypes(node, path = 'root') {
  const found = []
  if (Array.isArray(node)) {
    node.forEach((item, i) => found.push(...findArrayTypes(item, `${path}[${i}]`)))
    return found
  }
  if (node === null || typeof node !== 'object') return found
  if (Array.isArray(node.type)) found.push(`${path}.type`)
  for (const [k, v] of Object.entries(node)) found.push(...findArrayTypes(v, `${path}.${k}`))
  return found
}

test('plainToolSchema inlines direct $ref and nullable anyOf/oneOf $ref from $defs (#4985)', () => {
  const mcpSchema = {
    type: 'object',
    $defs: {
      DateRange: {
        type: 'object',
        properties: {
          start: { type: 'string', description: 'ISO-8601 start date' },
          end: { type: 'string', description: 'ISO-8601 end date' },
        },
        required: ['start'],
      },
      Priority: {
        type: 'string',
        enum: ['low', 'medium', 'high'],
      },
      Status: {
        type: ['string', 'null'],
        enum: ['open', 'closed', null],
      },
      NullOnly: {
        type: 'null',
      },
    },
    properties: {
      range: { $ref: '#/$defs/DateRange' },
      priority: { anyOf: [{ $ref: '#/$defs/Priority' }, { type: 'null' }] },
      altPriority: { oneOf: [{ type: 'null' }, { $ref: '#/$defs/Priority' }] },
      status: { anyOf: [{ $ref: '#/$defs/NullOnly' }, { $ref: '#/$defs/Status' }] },
    },
    required: ['range'],
  }

  const snapshot = JSON.parse(JSON.stringify(mcpSchema))
  const plain = plainToolSchema(mcpSchema)

  assert.deepEqual(mcpSchema, snapshot, 'input schema is never mutated')
  assert.deepEqual(findSchemaRefKeywords(plain), [])
  assert.deepEqual(findArrayTypes(plain), [])
  assert.deepEqual(plain, {
    type: 'object',
    properties: {
      range: {
        type: 'object',
        properties: {
          start: { type: 'string', description: 'ISO-8601 start date' },
          end: { type: 'string', description: 'ISO-8601 end date' },
        },
        required: ['start'],
      },
      priority: {
        type: 'string',
        enum: ['low', 'medium', 'high'],
      },
      altPriority: {
        type: 'string',
        enum: ['low', 'medium', 'high'],
      },
      status: {
        type: 'string',
        enum: ['open', 'closed'],
      },
    },
    required: ['range'],
  })
  assert.deepEqual(plainToolSchema(plain), plain, 'second pass is idempotent')
})

test('plainToolSchema resolves Draft-07 definitions, RFC 6901 escapes, and percent-encoded pointers (#4985)', () => {
  const schema = {
    type: 'object',
    definitions: {
      'ns/Type~1': {
        type: 'object',
        properties: {
          id: { type: ['string', 'null'] },
        },
        required: ['id'],
      },
      'My Type': {
        type: 'integer',
        minimum: 1,
      },
      Chained: { $ref: '#/definitions/My%20Type' },
    },
    properties: {
      escaped: { $ref: '#/definitions/ns~1Type~01' },
      encoded: { $ref: '#/definitions/My%20Type' },
      chained: { anyOf: [{ type: 'null' }, { $ref: '#/definitions/Chained' }] },
    },
  }

  const plain = plainToolSchema(schema)
  assert.deepEqual(findSchemaRefKeywords(plain), [])
  assert.deepEqual(findArrayTypes(plain), [])
  assert.deepEqual(plain, {
    type: 'object',
    properties: {
      escaped: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
      encoded: { type: 'integer', minimum: 1 },
      chained: { type: 'integer', minimum: 1 },
    },
  })
})

test('plainToolSchema preserves sibling description/default/properties on direct and nullable $ref (#4985)', () => {
  const schema = {
    type: 'object',
    $defs: {
      Priority: {
        type: 'string',
        enum: ['low', 'medium', 'high'],
        description: 'Generic priority level',
        default: 'low',
      },
      BaseFilter: {
        type: 'object',
        description: 'Generic filter',
        properties: {
          field: { type: 'string' },
        },
        required: ['field'],
      },
    },
    properties: {
      directPriority: {
        $ref: '#/$defs/Priority',
        description: 'Priority for direct call',
        default: 'high',
      },
      nullablePriority: {
        anyOf: [{ $ref: '#/$defs/Priority' }, { type: 'null' }],
        description: 'Optional task priority',
        default: null,
      },
      extendedFilter: {
        $ref: '#/$defs/BaseFilter',
        description: 'Filter with extra operator',
        properties: { op: { type: 'string', enum: ['eq', 'ne'] } },
        required: ['op'],
      },
    },
  }

  const plain = plainToolSchema(schema)
  assert.deepEqual(findSchemaRefKeywords(plain), [])
  assert.deepEqual(plain.properties.directPriority, {
    type: 'string',
    enum: ['low', 'medium', 'high'],
    description: 'Priority for direct call',
    default: 'high',
  })
  assert.deepEqual(plain.properties.nullablePriority, {
    type: 'string',
    enum: ['low', 'medium', 'high'],
    description: 'Optional task priority',
    default: null,
  })
  assert.deepEqual(plain.properties.extendedFilter, {
    type: 'object',
    description: 'Filter with extra operator',
    properties: {
      field: { type: 'string' },
      op: { type: 'string', enum: ['eq', 'ne'] },
    },
    required: ['field', 'op'],
  })
})

test('plainToolSchema breaks self-recursive, mutually recursive, and root-self $ref cycles while keeping top-level structure (#4985)', () => {
  const schema = {
    type: 'object',
    $defs: {
      NodeA: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          next: { $ref: '#/$defs/NodeB', description: 'link to B' },
        },
        required: ['name'],
      },
      NodeB: {
        type: 'object',
        properties: {
          weight: { type: 'number' },
          back: { $ref: '#/$defs/NodeA', description: 'back to A' },
        },
      },
      Expr: {
        anyOf: [
          { $ref: '#/$defs/Expr' },
          { type: 'string', description: 'literal expression' },
        ],
      },
    },
    properties: {
      graph: { $ref: '#/$defs/NodeA' },
      expr: { $ref: '#/$defs/Expr' },
      self: { $ref: '#', description: 'root self reference' },
    },
  }

  const snapshot = JSON.parse(JSON.stringify(schema))
  const plain = plainToolSchema(schema)
  assert.deepEqual(schema, snapshot, 'recursive schema input is never mutated')
  assert.deepEqual(findSchemaRefKeywords(plain), [])
  assert.deepEqual(plain.properties.graph, {
    type: 'object',
    properties: {
      name: { type: 'string' },
      next: {
        type: 'object',
        description: 'link to B',
        properties: {
          weight: { type: 'number' },
          back: { description: 'back to A' },
        },
      },
    },
    required: ['name'],
  })
  assert.deepEqual(plain.properties.expr, {
    type: 'string',
    description: 'literal expression',
  })
  assert.deepEqual(plain.properties.self, { description: 'root self reference' })
})

test('plainToolSchema cleans unresolvable external $ref, broken pointers, and $dynamicRef without harming valid union branches (#4985)', () => {
  const schema = {
    type: 'object',
    $dynamicAnchor: 'rootMeta',
    $defs: {
      Valid: { type: 'integer', minimum: 0 },
    },
    properties: {
      externalStandalone: { $ref: 'https://example.com/schema.json' },
      brokenStandalone: { $ref: '#/$defs/Missing', description: 'kept sibling' },
      protoStandalone: { $ref: '#/$defs/__proto__' },
      externalUnion: {
        anyOf: [
          { $ref: 'https://example.com/schema.json' },
          { type: 'string', description: 'fallback text' },
        ],
      },
      brokenUnionWithSibling: {
        oneOf: [
          { $ref: '#/$defs/Missing', description: 'broken branch' },
          { $ref: '#/$defs/Valid' },
        ],
      },
      dynamicUnion: {
        anyOf: [
          { $dynamicRef: '#rootMeta' },
          { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
        ],
      },
      recursiveRefUnion: {
        anyOf: [
          { $recursiveRef: '#' },
          { type: 'boolean' },
        ],
      },
      allOfFallback: {
        allOf: [
          { $ref: 'https://example.com/base.json' },
          { type: 'object', properties: { id: { type: 'string' } } },
        ],
      },
    },
  }

  const plain = plainToolSchema(schema)
  assert.deepEqual(findSchemaRefKeywords(plain), [])
  assert.equal(plain.$dynamicAnchor, undefined)
  assert.deepEqual(plain.properties.externalStandalone, {})
  assert.deepEqual(plain.properties.brokenStandalone, { description: 'kept sibling' })
  assert.deepEqual(plain.properties.protoStandalone, {})
  assert.deepEqual(plain.properties.externalUnion, { type: 'string', description: 'fallback text' })
  assert.deepEqual(plain.properties.brokenUnionWithSibling, { type: 'integer', minimum: 0 })
  assert.deepEqual(plain.properties.dynamicUnion, {
    type: 'object',
    properties: { key: { type: 'string' } },
    required: ['key'],
  })
  assert.deepEqual(plain.properties.recursiveRefUnion, { type: 'boolean' })
  assert.deepEqual(plain.properties.allOfFallback, {
    type: 'object',
    properties: { id: { type: 'string' } },
  })
})

test('plainToolSchema keeps keyword-named parameters and literal $ref defaults intact while resolving real refs (#4985)', () => {
  const schema = {
    type: 'object',
    $defs: {
      Label: { type: 'string', minLength: 1 },
    },
    properties: {
      $ref: { $ref: '#/$defs/Label' },
      $defs: { type: 'string' },
      definitions: { type: 'boolean' },
      payload: {
        type: 'object',
        default: { $ref: '#/$defs/literal', definitions: { kept: true } },
      },
    },
    required: ['$ref'],
  }

  const plain = plainToolSchema(schema)
  assert.deepEqual(findSchemaRefKeywords(plain), [])
  assert.deepEqual(plain, {
    type: 'object',
    properties: {
      $ref: { type: 'string', minLength: 1 },
      $defs: { type: 'string' },
      definitions: { type: 'boolean' },
      payload: {
        type: 'object',
        default: { $ref: '#/$defs/literal', definitions: { kept: true } },
      },
    },
    required: ['$ref'],
  })
})

test('local-agents/mcp flattenSchema and LoopbackMcp tools/list expose inlined $ref schemas end-to-end (#4985)', async () => {
  const parameters = {
    type: 'object',
    $defs: {
      DateRange: {
        type: 'object',
        properties: {
          start: { type: 'string', description: 'ISO-8601 start date' },
          end: { type: ['string', 'null'], description: 'ISO-8601 end date' },
        },
        required: ['start'],
      },
      Priority: {
        type: 'string',
        enum: ['low', 'medium', 'high'],
      },
    },
    properties: {
      range: { $ref: '#/$defs/DateRange' },
      priority: { anyOf: [{ $ref: '#/$defs/Priority' }, { type: 'null' }] },
    },
    required: ['range'],
  }
  const snapshot = JSON.parse(JSON.stringify(parameters))

  const flat = flattenSchema(parameters)
  assert.deepEqual(findSchemaRefKeywords(flat), [])
  assert.deepEqual(findArrayTypes(flat), [])
  assert.deepEqual(flat.properties.range, {
    type: 'object',
    properties: {
      start: { type: 'string', description: 'ISO-8601 start date' },
      end: { type: 'string', description: 'ISO-8601 end date' },
    },
    required: ['start'],
  })
  assert.deepEqual(flat.properties.priority, {
    type: 'string',
    enum: ['low', 'medium', 'high'],
  })
  assert.deepEqual(parameters, snapshot, 'flattenSchema never mutates input')

  const tools = [{ name: 'query_tasks', description: 'Query tasks by range and priority', parameters }]
  const mcp = new LoopbackMcp(() => tools, async () => ({ text: 'ok' }))
  await mcp.listen()
  try {
    const response = await fetch(mcp.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${mcp.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    assert.equal(response.status, 200)
    const body = await response.json()
    const listedSchema = body.result.tools[0].inputSchema
    assert.deepEqual(findSchemaRefKeywords(listedSchema), [])
    assert.deepEqual(findArrayTypes(listedSchema), [])
    assert.deepEqual(listedSchema, flat)
    assert.deepEqual(parameters, snapshot, 'LoopbackMcp tools/list never mutates tool parameters')
  } finally {
    mcp.close()
    mcp.server.closeAllConnections()
  }

  // Also verify deferred tool schema returned on-demand by dsbot_list_tools({ name })
  // under a tight schemaBudget preserves inlined $ref definitions.
  const paddedTools = [
    { name: 'big_other_tool', description: 'x'.repeat(2_000), parameters: { type: 'object', properties: {} } },
    { name: 'query_tasks', description: 'y'.repeat(2_000), parameters },
  ]
  const budgeted = new LoopbackMcp(() => paddedTools, async () => ({ text: 'ok' }), { schemaBudget: 2_200 })
  await budgeted.listen()
  try {
    const response = await fetch(budgeted.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${budgeted.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: META_LIST_TOOLS, arguments: { name: 'query_tasks' } },
      }),
    })
    assert.equal(response.status, 200)
    const raw = await response.text()
    const events = raw.split(/\r?\n\r?\n/u)
      .map(block => block.split(/\r?\n/u).filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n'))
      .filter(Boolean)
      .map(json => JSON.parse(json))
    const final = events.find(event => event.id === 2)
    assert.ok(final, 'dsbot_list_tools returned a JSON-RPC reply')
    const detail = JSON.parse(final.result.content[0].text)
    assert.deepEqual(findSchemaRefKeywords(detail.inputSchema), [])
    assert.deepEqual(findArrayTypes(detail.inputSchema), [])
    assert.deepEqual(detail.inputSchema, flat)
  } finally {
    budgeted.close()
    budgeted.server.closeAllConnections()
  }
})
