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
  assert.equal(approvalDetailPath({ detail: { code: '{"content":"no path here"}' } }), '')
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
  assert.equal(approvalDetailPath({ detail: { code: '{"file_path":"/data/prod/cfg.yaml"' } }), '')
})

test('forward-slash drive and relative paths shorten while URLs and commands stay whole', () => {
  assert.equal(approvalDetailPath({ detail: { code: 'C:/Users/alice/worktrees/release-2026/config.yaml' } }), 'release-2026/config.yaml')
  assert.equal(approvalDetailPath({ detail: { code: 'ds-bot/src/host/im/platforms/wecom.js' } }), 'platforms/wecom.js')
  assert.equal(approvalDetailPath({ detail: { code: './scripts/run.sh' } }), 'scripts/run.sh')
  assert.equal(approvalDetailPath({ detail: { code: 'https://example.com/a/b' } }), 'https://example.com/a/b')
  assert.equal(approvalDetailPath({ detail: { code: 'npm install --no-fund' } }), 'npm install --no-fund')
})
