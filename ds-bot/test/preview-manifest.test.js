import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parsePluginPreview, parsePluginSkill } from '../src/host/plugins/preview-manifest.js'

const json = value => Buffer.from(JSON.stringify(value))
const schema = (version, file) => 'https://agent-plugins.org/schemas/' + version + '/' + file + '.schema.json'
const skill = Buffer.from('---\nname: demo\ndescription: >-\n  Explain examples\n---\nInstructions')
const local = { type: 'stdio', command: 'node' }
const http = { type: 'streamable-http', url: 'https://example.org/mcp' }

function preview(version, root, servers, entries = {}) {
  const files = new Map([
    ['plugin.json', json({ $schema: schema(version, 'plugin'), name: 'a.b-c', ...root })],
    ['mcp.json', json({ $schema: schema(version, 'mcp'), mcpServers: servers })],
    ...Object.entries(entries),
  ])
  return parsePluginPreview(files, new Set(['bin', 'skills', 'skills/demo']))
}

test('quoted policies and camelCase are rejected, quoted descriptions decode escapes', () => {
  const parse = fields => parsePluginSkill('demo', Buffer.from(`---\nname: demo\n${fields}\n---\nBody`))
  for (const field of ['user-invocable: "false"', "disable-model-invocation: 'true'", 'userInvocable: yes', 'disableModelInvocation: "true"', 'modelInvocable: yes']) {
    assert.equal(parse('description: Demo\n' + field), false, field)
  }
  assert.equal(parse("description: 'It''s here'").description, "It's here")
  assert.equal(parse('description: "Say \\"hi\\""').description, 'Say "hi"')
})

for (const version of ['1.0.0', '1.1.0']) {
  test(version + ' isolates broken components and keeps private inputs out of preview', () => {
    const result = preview(version, {
      version: 'development', extensions: { 'org.example': { token: 'private' } }, extra: 'private',
    }, {
      bad: { ...local, url: http.url },
      bundled: { ...local, command: './bin/tool', args: ['private', '${PLUGIN_DATA}'], env: { TOKEN: 'private' }, cwd: '${PLUGIN_ROOT}/bin' },
      remote: { ...http, url: 'https://example.org/private?mode=${PLUGIN_ROOT}', headers: { 'X-Mode': '${PLUGIN_DATA}' } },
      old: { ...http, type: 'sse' },
    }, {
      'skills/demo/SKILL.md': skill, 'skills/other/SKILL.md': skill,
      'skills/nested/demo/SKILL.md': skill, 'hooks.json': null, 'bin/tool': null,
    })
    assert.deepEqual(result, {
      name: 'a.b-c', version: 'development', schemaVersion: version,
      components: [
        { type: 'skill', id: 'demo', dependencies: [] },
        { type: 'mcp', id: 'bundled', transport: 'stdio', program: './bin/tool', dependencies: ['PLUGIN_ROOT', 'PLUGIN_DATA'] },
        { type: 'mcp', id: 'remote', transport: 'streamable-http', target: 'https://example.org', dependencies: [] },
      ],
      diagnostics: ['Ignored unknown plugin.json field (extra)', 'Skipped invalid skill (other)', 'Skipped invalid MCP server (bad)',
        'Skipped unsupported SSE server (old)', 'Skipped unsupported hooks.json'],
    })
  })
}

test('version-specific fields use the declared schema', () => {
  const extended = { ...local, extensions: { 'org.example': {} } }
  const legacy = preview('1.0.0', { displayName: false }, { extended })
  assert.equal(legacy.components.length, 0)
  assert.match(legacy.diagnostics.join(' '), /unknown.*No usable/u)
  assert.deepEqual(preview('1.1.0', { displayName: 'Demo' }, { extended }).diagnostics, [])
  for (const root of [{ displayName: false }, { name: 'a--b' }, { name: 'x\n' }, { name: 'a'.repeat(65) },
    { version: 1 }, { author: { extra: true } }, { keywords: [1] }, { extensions: { bad: [] } }, { $schema: 'private' }]) {
    assert.throws(() => preview('1.1.0', root, {}), { code: 'bot/invalid', message: /Invalid|Unsupported/u })
  }
  assert.throws(() => parsePluginPreview(new Map([['plugin.json', Buffer.from('private')]]), new Set()),
    { code: 'bot/invalid', message: /invalid plugin\.json/u })
})

test('skill descriptions distinguish quoted hashes, inline comments and block scalar headers', () => {
  for (const description of [
    '"Format C# and #1 headings"',
    "'Format ''C#'' and #1 headings' # outside the value",
    '"Format \\"C#\\" and #1 headings" # outside the value',
    '"Generate reports: daily"',
    "'Generate reports: daily'",
    'Read https://example.org/docs for help',
    'Format C# # outside the value',
    "'|' # a quoted indicator is text",
    '|-  \n  Format C#',
    '>+ # fold the description\n  Format #1 headings',
  ]) {
    const bytes = Buffer.from('---\nname: demo\ndescription: ' + description + '\n---\n')
    assert.deepEqual(preview('1.1.0', {}, {}, { 'skills/demo/SKILL.md': bytes }).components,
      [{ type: 'skill', id: 'demo', dependencies: [] }], description)
  }
  for (const description of [
    '"" # empty', '"unclosed # heading', '"first" "second"', '| # empty', "''",
    'Generate reports: daily',
    'Generate reports:',
    'Generate reports: # trailing colon before comment',
  ]) {
    const bytes = Buffer.from('---\nname: demo\ndescription: ' + description + '\n---\n')
    assert.deepEqual(preview('1.1.0', {}, {}, { 'skills/demo/SKILL.md': bytes }).diagnostics,
      ['Skipped invalid skill (demo)', 'No usable components'], description)
  }
  for (const meta of [
    '{author: Example}',
    '{ author: "Jane Doe", version: \'1.0\', note: "C# } ok" } # trailing comment',
    '{url: https://example.org, tags: [a, b], nested: {k: v}}',
    '{}',
    '# block follows\n  author: Example',
    '{\n  author: Example,\n  version: "1.0"\n  }',
    '{author: Example,\n  version: "1.0"}',
    '{\n  # wrapped comment\n  author: "Jane Doe",\n  tags: [\n    a,\n    b\n  ]\n}',
    '{\n  author: Example\n}   ',
    '{\n  author: Example\n}   # trailing comment',
    '{\n  author:\n    Jane Doe\n}',
    '{\n  author: Jane\n    Doe,\n  version: "1.0"\n}',
    '{\n  author: Jane\n\n    Doe\n}',
    '{\n  tags: [\n    Jane\n      Doe,\n    other\n  ]\n}',
  ]) {
    const inlineMeta = Buffer.from('---\nname: demo\ndescription: Valid skill\nmetadata: ' + meta + '\n---\n')
    assert.deepEqual(preview('1.1.0', {}, {}, { 'skills/demo/SKILL.md': inlineMeta }).components,
      [{ type: 'skill', id: 'demo', dependencies: [] }], meta)
  }
  // Multiline metadata must not swallow following top-level fields or supply a missing name.
  const wrappedBeforeDesc = Buffer.from('---\nname: demo\nmetadata: {\n  author: Example,\n  version: "1.0"\n  }\ndescription: Valid skill\n---\n')
  assert.deepEqual(preview('1.1.0', {}, {}, { 'skills/demo/SKILL.md': wrappedBeforeDesc }).components,
    [{ type: 'skill', id: 'demo', dependencies: [] }])
  const trailingSpaceCloseBeforeDesc = Buffer.from('---\nname: demo\nmetadata: {\n  author: Example\n}   \ndescription: Valid skill\n---\n')
  assert.deepEqual(preview('1.1.0', {}, {}, { 'skills/demo/SKILL.md': trailingSpaceCloseBeforeDesc }).components,
    [{ type: 'skill', id: 'demo', dependencies: [] }])
  const smuggledName = Buffer.from('---\nmetadata: {\n  name: demo\n  }\ndescription: Valid skill\n---\n')
  assert.deepEqual(preview('1.1.0', {}, {}, { 'skills/demo/SKILL.md': smuggledName }).diagnostics,
    ['Skipped invalid skill (demo)', 'No usable components'])
  const deepSeq = '{a:' + '['.repeat(6000) + ']'.repeat(6000) + '}'
  const deepMap = '{a:'.repeat(64) + '1' + '}'.repeat(64)
  for (const badMeta of [
    '{author: Example',
    '{author: Example}}',
    '{author: Example} trailing',
    '{author: Example}#missing-space',
    'author: Example',
    '{author: "unterminated}',
    '{author: a: b}',
    '{: Example}',
    '{\n  author: Example,\n  version: "1.0"',
    '{\n  author: Example\n  version: "1.0"\n  }',
    '{\n  author\n  : Jane Doe\n}',
    '{\n  author # comment\n  : Jane Doe\n}',
    '{\n  "author\n  name": Jane\n}',
    '{\n  author: Jane # comment\n    Doe\n}',
    '{\n  author: Example\n}#missing-space',
    deepSeq,
    deepMap,
  ]) {
    const malformed = Buffer.from('---\nname: demo\ndescription: Valid skill\nmetadata: ' + badMeta + '\n---\n')
    assert.deepEqual(preview('1.1.0', {}, {}, { 'skills/demo/SKILL.md': malformed }).diagnostics,
      ['Skipped invalid skill (demo)', 'No usable components'], badMeta.slice(0, 64))
  }
  // Deeply nested bad skill must be isolated without breaking sibling components.
  const isolated = preview('1.1.0', {}, { local }, {
    'skills/demo/SKILL.md': skill,
    'skills/bad/SKILL.md': Buffer.from('---\nname: bad\ndescription: Deep\nmetadata: ' + deepSeq + '\n---\n'),
  })
  assert.deepEqual(isolated.components.map(c => c.id), ['demo', 'local'])
  assert.deepEqual(isolated.diagnostics, ['Skipped invalid skill (bad)'])
})

test('quoted skill descriptions and boolean invocation flags share one parser', () => {
  const frontmatter = flag => Buffer.from(
    '---\nname: demo\ndescription: "Format #1 headings" # outside the value\n' +
    'user-invocable: false # outside the value\ndisable-model-invocation: ' + flag + '\n---\nInstructions',
  )
  const skill = parsePluginSkill('demo', frontmatter('true'))
  assert.equal(skill.description, 'Format #1 headings')
  assert.equal(skill.values.get('user-invocable'), 'false')
  assert.equal(skill.values.get('disable-model-invocation'), 'true')
  assert.equal(skill.content, 'Instructions')
  assert.equal(parsePluginSkill('demo', frontmatter('yes')), false)
})

test('a mismatched MCP schema skips only MCP', () => {
  const result = preview('1.1.0', {}, {}, {
    'mcp.json': json({ $schema: schema('1.0.0', 'mcp'), mcpServers: { local } }), 'skills/demo/SKILL.md': skill,
  })
  assert.deepEqual(result.components, [{ type: 'skill', id: 'demo', dependencies: [] }])
  assert.match(result.diagnostics[0], /schema/u)
})

test('unsafe and unknown servers are skipped individually', () => {
  const invalid = [
    ...['../tool', './bin/../tool', 'bin/tool', 'node -e private', 'C:\\tool', './missing', '${PLUGIN_ROOT}/tool'].map(command => ({ ...local, command })),
    ...['bin', '/bin', './missing', '${PLUGIN_DATA}/../bin', './..\\bin'].map(cwd => ({ ...local, cwd })),
    ...['PLUGIN_ROOT', 'PLUGIN_DATA'].map(key => ({ ...local, env: { [key]: 'private' } })),
    ...['http://127.example.org', 'http://example.org', 'https://private@host', 'https://host/#', 'file:///private'].map(url => ({ ...http, url })),
    ...['Authorization', 'Proxy-Authorization', 'Cookie', 'X-API-Key', 'X-Auth-Token', 'X-Secret-Key', 'X-Access-Key', 'X-Private-Key', 'X-Auth-Key'].map(key => ({ ...http, headers: { [key]: 'test' } })),
    ...['access_token', 'api%5Fkey', 'secret_key', 'access_key', 'private_key', 'password', 'client_secret', 'X-Amz-Signature'].map(key => ({ ...http, url: http.url + '?' + key + '=private' })),
    { ...local, type: 'unknown' }, { ...local, args: [1] }, { ...local, extra: 1 },
    { ...http, headers: { X: 'private', x: 'other' } }, { ...http, headers: { X: 'private\n' } },
  ]
  const servers = {
    ...invalid,
    local,
    loop: { ...http, url: 'http://[::1]:8000/mcp?idempotency_key=ok' },
    data: { ...local, cwd: '${PLUGIN_DATA}/cache' },
  }
  const result = preview('1.1.0', {}, servers)
  assert.deepEqual(result.components.map(item => item.id), ['local', 'loop', 'data'])
  assert.equal(result.diagnostics.length, invalid.length)
  assert.doesNotMatch(JSON.stringify(result), /private/u)
})

test('MCP server IDs with leading or trailing whitespace are skipped with a distinct diagnostic', () => {
  const result = preview('1.1.0', {}, { review: local, 'review ': local, ' sync': local })
  assert.deepEqual(result.components.map(item => item.id), ['review'])
  assert.deepEqual(result.diagnostics, [
    'Skipped MCP server with surrounding whitespace (review)',
    'Skipped MCP server with surrounding whitespace (sync)',
  ])
})
