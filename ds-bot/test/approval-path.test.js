import assert from 'node:assert/strict'
import { test } from 'node:test'
import { approvalDetailPath } from '../src/host/im/approval-path.js'

// A pure path may lose its head segments: the tail names the file being
// approved, which is all a card budget can hold.
test('a pure path shortens to its last two segments', () => {
  assert.equal(approvalDetailPath({ detail: { code: '/data/prod/config.yaml' } }), 'prod/config.yaml')
  assert.equal(approvalDetailPath({ detail: { code: '~/.ssh/known_hosts' } }), '.ssh/known_hosts')
  assert.equal(approvalDetailPath({ detail: { code: 'C:\\data\\prod\\config.yaml' } }), 'prod/config.yaml')
})

// Separator-only values are not a path whose head can be dropped: shortening
// them would produce '' and hide the primary argument from the card.
test('a separator-only path falls back to the original value', () => {
  assert.equal(approvalDetailPath({ detail: { code: '/' } }), '/')
  assert.equal(approvalDetailPath({ detail: { code: '//' } }), '//')
  assert.equal(approvalDetailPath({ detail: { code: '\\' } }), '\\')
  assert.equal(approvalDetailPath({ detail: { code: '///', codeField: 'file_path' } }), '///')
})

// A value with whitespace is a command line, not a path: the tail carries the
// meaning (and possibly the dangerous verb), so it is kept whole — the card
// shortens it for display, and the plain-message detail stays complete.
test('a command line is kept whole, never cut to its last two segments', () => {
  assert.equal(approvalDetailPath({ detail: { code: '/bin/sh -c "rm -rf /data"' } }), '/bin/sh -c "rm -rf /data"')
  assert.equal(approvalDetailPath({ detail: { code: 'npm install --no-fund --no-audit' } }), 'npm install --no-fund --no-audit')
})

// The legacy JSON fallback extracts the file_path — and that extracted value
// obeys the same rule: a path with spaces is kept whole.
test('a JSON body contributes its file_path under the same rules', () => {
  assert.equal(approvalDetailPath({ detail: { code: '{"file_path":"/data/prod/config.yaml","content":"…"}' } }), 'prod/config.yaml')
  assert.equal(approvalDetailPath({ detail: { code: '{"file_path":"/home/u/my docs/notes.txt"}' } }), '/home/u/my docs/notes.txt')
  // A JSON object without file_path falls back to the original text (never '')
  // and continues through the normal rules (whitespace keeps it whole).
  assert.equal(approvalDetailPath({ detail: { code: '{"content":"no path here"}' } }), '{"content":"no path here"}')
})

test('a brace command that is not JSON falls back to the original value and stays whole', () => {
  assert.equal(approvalDetailPath({ detail: { code: '{ rm -rf /data/prod; }' } }), '{ rm -rf /data/prod; }')
  assert.equal(approvalDetailPath({ detail: { code: '{ rm -rf /data/prod; }', codeField: 'command' } }), '{ rm -rf /data/prod; }')
})

test('commands and queries keep their whole value when the source field is known', () => {
  assert.equal(approvalDetailPath({ detail: { code: 'rm${IFS}/etc/passwd', codeField: 'command' } }), 'rm${IFS}/etc/passwd')
  assert.equal(approvalDetailPath({ detail: { code: 'rm${IFS}/etc/passwd' } }), 'rm${IFS}/etc/passwd')
  assert.equal(approvalDetailPath({ detail: { code: 'owner/repo/path', codeField: 'query' } }), 'owner/repo/path')
  assert.equal(approvalDetailPath({ detail: { code: 'https://example.com/a/b', codeField: 'url' } }), 'https://example.com/a/b')
  assert.equal(approvalDetailPath({ detail: { code: '/data/prod/config.yaml', codeField: 'file_path' } }), 'prod/config.yaml')
  assert.equal(approvalDetailPath({ detail: { code: '/data/prod/config.yaml', codeField: 'path' } }), 'prod/config.yaml')
})

test('an explicit command/query/url field keeps JSON-looking text verbatim', () => {
  const code = '{"file_path":"/data/prod/config.yaml"}'
  for (const codeField of ['command', 'query', 'url']) {
    assert.equal(approvalDetailPath({ detail: { code, codeField } }), code, `${codeField} is not reinterpreted as a JSON file_path`)
  }
  assert.equal(approvalDetailPath({ detail: { code, codeField: 'file_path' } }), 'prod/config.yaml', 'a path field still uses the file_path shortcut')
})

// Absent or unusable input stays quiet.
test('absent input returns an empty string', () => {
  assert.equal(approvalDetailPath(undefined), '')
  assert.equal(approvalDetailPath({}), '')
  assert.equal(approvalDetailPath({ detail: { code: '' } }), '')
})

test('JSON file_path is decoded as JSON (unicode escapes and escaped quotes)', () => {
  assert.equal(approvalDetailPath({ detail: { code: '{"file_path":"/data/\\u4ea7/cfg.yaml"}' } }), '产/cfg.yaml')
  assert.equal(approvalDetailPath({ detail: { code: JSON.stringify({ file_path: '/data/x"y/z.sh' }) } }), 'x"y/z.sh')
  // Malformed JSON keeps the original text rather than hiding it as ''.
  assert.equal(approvalDetailPath({ detail: { code: '{"file_path":"/data/prod/cfg.yaml"' } }), '{"file_path":"/data/prod/cfg.yaml"')
})

test('forward-slash drive and relative paths shorten while URLs and commands stay whole', () => {
  assert.equal(approvalDetailPath({ detail: { code: 'C:/Users/alice/worktrees/release-2026/config.yaml' } }), 'release-2026/config.yaml')
  assert.equal(approvalDetailPath({ detail: { code: 'ds-bot/src/host/im/platforms/wecom.js' } }), 'platforms/wecom.js')
  assert.equal(approvalDetailPath({ detail: { code: './scripts/run.sh' } }), 'scripts/run.sh')
  assert.equal(approvalDetailPath({ detail: { code: 'https://example.com/a/b' } }), 'https://example.com/a/b')
  assert.equal(approvalDetailPath({ detail: { code: 'npm install --no-fund' } }), 'npm install --no-fund')
})
