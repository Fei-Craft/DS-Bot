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

for (const version of ['1.0.0', '1.1.0']) {
  test(version + ' isolates broken components and keeps private inputs out of preview', () => {
    const result = preview(version, {
      version: 'development', extensions: { 'org.example': { token: 'private' } }, extra: 'private',
    }, {
      bad: { ...local, url: http.url },
      bundled: { ...local, command: './bin/tool', args: ['private', '${PLUGIN_DATA}'], env: { MODE: 'private' }, cwd: '${PLUGIN_ROOT}/bin' },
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

test('skill descriptions preserve quoted hashes and strip only trailing comments', () => {
  const parse = description => parsePluginSkill('demo', Buffer.from('---\nname: demo\ndescription: ' + description + '\n---\n'))
  assert.equal(parse('"Review issue #42"').description, 'Review issue #42')
  assert.equal(parse("'Review issue #42' # comment").description, 'Review issue #42')
  assert.equal(parse('"Review issue #42" # comment with a closing "').description, 'Review issue #42')
  assert.equal(parse('Review issue #42').description, 'Review issue')
  for (const invalid of ['""', '"Review issue #42', '"Review issue #42" trailing']) assert.equal(parse(invalid), false)
})

test('version-specific fields use the declared schema', () => {
  const extended = { ...local, extensions: { 'org.example': {} } }
  const legacy = preview('1.0.0', { displayName: false }, { extended })
  assert.equal(legacy.components.length, 0)
  assert.match(legacy.diagnostics.join(' '), /unknown.*No usable/u)
  assert.deepEqual(preview('1.1.0', { displayName: 'Demo' }, { extended }).diagnostics, [])
  for (const root of [{ displayName: false }, { name: 'a--b' }, { name: 'x\n' }, { name: 'a'.repeat(65) },
    { version: 1 }, { author: { extra: true } }, { keywords: [1] }, { extensions: { bad: [] } }, { $schema: 'private' }]) {
    assert.throws(() => preview('1.1.0', root, {}), /Invalid|Unsupported/u)
  }
  assert.throws(() => parsePluginPreview(new Map([['plugin.json', Buffer.from('private')]]), new Set()), /invalid plugin\.json/u)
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
    ...['PLUGIN_ROOT', 'PLUGIN_DATA', 'PATH', 'LD_PRELOAD', 'MY_TOKEN'].map(key => ({ ...local, env: { [key]: 'private' } })),
    ...['http://127.example.org', 'http://example.org', 'https://private@host', 'https://host/#', 'file:///private'].map(url => ({ ...http, url })),
    ...['Authorization', 'Proxy-Authorization', 'Cookie', 'X-API-Key', 'X-Auth-Token', 'Accept', 'Host', 'Content-Type', 'Sec-Fetch-Site'].map(key => ({ ...http, headers: { [key]: 'test' } })),
    ...['access_token', 'api%5Fkey', 'password', 'client_secret', 'X-Amz-Signature'].map(key => ({ ...http, url: http.url + '?' + key + '=private' })),
    { ...local, type: 'unknown' }, { ...local, args: [1] }, { ...local, extra: 1 },
    { ...http, headers: { X: 'private', x: 'other' } }, { ...http, headers: { X: 'private\n' } },
  ]
  const servers = { ...invalid, local, loop: { ...http, url: 'http://[::1]:8000/mcp' }, data: { ...local, cwd: '${PLUGIN_DATA}/cache' } }
  const result = preview('1.1.0', {}, servers)
  assert.deepEqual(result.components.map(item => item.id), ['local', 'loop', 'data'])
  assert.equal(result.diagnostics.length, invalid.length)
  assert.doesNotMatch(JSON.stringify(result), /private/u)
})

test('inline skill metadata validates YAML flow mapping syntax', () => {
  for (const meta of [
    '{author: Example}',
    '{ author: "Jane", note: "C# } ok" } # comment',
    '{}',
    '{\n  author: Example,\n  version: "1.0"\n  }',
    '{author: Example,\n  version: "1.0"}',
    '{author: Example\n  Team,\n  version: "1.0"}',
  ]) {
    const bytes = Buffer.from('---\nname: demo\ndescription: Valid skill\nmetadata: ' + meta + '\n---\n')
    assert.deepEqual(preview('1.1.0', {}, {}, { 'skills/demo/SKILL.md': bytes }).components,
      [{ type: 'skill', id: 'demo', dependencies: [] }], meta)
  }
  const wrappedBeforeDesc = Buffer.from('---\nname: demo\nmetadata: {\n  author: Example,\n  version: "1.0"\n  }\ndescription: Valid skill\n---\n')
  assert.deepEqual(preview('1.1.0', {}, {}, { 'skills/demo/SKILL.md': wrappedBeforeDesc }).components,
    [{ type: 'skill', id: 'demo', dependencies: [] }])
  for (const badMeta of [
    '{author: Example',
    '{author: Example} extra',
    '{author: Example}#missing-space',
    'author: Example',
    '{author: "unterminated}',
    '{\n  author: Example,\n  version: "1.0"',
    '{\n  author: Example\n  version: "1.0"\n  }',
    '{author: Example # comment\n  Team}',
  ]) {
    const bytes = Buffer.from('---\nname: demo\ndescription: Valid skill\nmetadata: ' + badMeta + '\n---\n')
    assert.deepEqual(preview('1.1.0', {}, {}, { 'skills/demo/SKILL.md': bytes }).diagnostics,
      ['Skipped invalid skill (demo)', 'No usable components'], badMeta)
  }
})
