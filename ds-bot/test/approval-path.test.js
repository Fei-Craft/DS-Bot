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
  assert.equal(approvalDetailPath({ detail: { code: '{"file_path":"/home/user/my docs/notes.txt"}' } }), '/home/user/my docs/notes.txt')
  assert.equal(approvalDetailPath({ detail: { code: '{"content":"no path here"}' } }), '')
})

test('a JSON body uses the top-level file_path, not a nested edit path', () => {
  assert.equal(approvalDetailPath({ detail: { code: '{"edits":[{"file_path":"/tmp/other.txt"}],"file_path":"/prod/config.yaml"}' } }), 'prod/config.yaml')
  assert.equal(approvalDetailPath({ detail: { code: '{"file_path":"/a/b\\"c/e.txt"}' } }), 'b"c/e.txt')
})

// Absent or unusable input stays quiet.
test('absent input returns an empty string', () => {
  assert.equal(approvalDetailPath(undefined), '')
  assert.equal(approvalDetailPath({}), '')
  assert.equal(approvalDetailPath({ detail: { code: '' } }), '')
})
