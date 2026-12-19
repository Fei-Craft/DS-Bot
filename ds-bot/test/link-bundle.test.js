import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bundleLink } from '../scripts/build-link.mjs'

test('bundleLink builds a valid ESM phone-link bundle from ../link/src', async () => {
  const source = await bundleLink()
  assert.ok(source.length > 1000, 'link.js output must be non-empty')
  assert.match(source, /createRequire as __dsbLinkCreateRequire/u)
  assert.match(source, /\bLINK_PATH\b/u)
  assert.match(source, /\bRelayTransport\b/u)
  assert.match(source, /\bSecureTransport\b/u)
})
