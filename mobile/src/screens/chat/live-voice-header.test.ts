import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { LIVE_VOICE_HEADER_RE, stripLiveVoiceHeader } from '../../../../ds-bot/src/shared/live-voice-header.js'
import { cleanPreview } from './settled.ts'

test('P1-23: mobile strips Live voice headers defensively for older Hosts', () => {
  const header = '[Live voice · Live voice mode: reply conversationally. Visible workspace: file=/repo/src/app.js:42]\n'
  assert.equal(LIVE_VOICE_HEADER_RE.test(header), true)
  assert.equal(stripLiveVoiceHeader(`${header}What failed in CI?`), 'What failed in CI?')
  assert.equal(stripLiveVoiceHeader('Plain message'), 'Plain message')
  assert.equal(cleanPreview(`${header}What failed in CI?`), 'What failed in CI?')
  assert.equal(
    cleanPreview(`[A long message: 5000 characters. See full text in chat.]\n${header}hello`),
    'hello',
    'nested [A long message: ...] + [Live voice · ...] prefixes must both be stripped',
  )

  // Guard that items.tsx wires stripLiveVoiceHeader from ds-bot/src/shared/live-voice-header.js for user bubbles & copy source.
  const itemsSource = readFileSync(new URL('./items.tsx', import.meta.url), 'utf8')
  assert.match(itemsSource, /from\s+['"]\.\.\/\.\.\/\.\.\/\.\.\/ds-bot\/src\/shared\/live-voice-header\.js['"]/)
  assert.match(itemsSource, /item\.kind === 'user' \? stripLiveVoiceHeader\(/)
})
