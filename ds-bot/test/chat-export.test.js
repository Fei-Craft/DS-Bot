import test from 'node:test'
import assert from 'node:assert/strict'
import { readZipBuffer } from '../src/shared/zip.js'
import { buildConversationDocx } from '../src/shared/docx.js'
import {
  formatConversationMarkdown,
  formatConversationJson,
  formatConversationExport,
} from '../src/shared/chat-export.js'
import { exportConversation } from '../src/host/chat-export.js'

const SAMPLE_TRANSCRIPT = {
  title: 'Architect',
  exportedAt: '2026-01-15T12:00:00.000Z',
  target: { id: 'bot-architect', kind: 'bot', name: 'Architect' },
  messages: [
    {
      role: 'user',
      speaker: 'You',
      timestamp: '2026-01-15T11:55:00.000Z',
      text: 'Can you summarize the backup plan?',
    },
    {
      role: 'assistant',
      speaker: 'Architect',
      timestamp: '2026-01-15T11:56:00.000Z',
      text: [
        '## Plan Overview',
        '',
        'Here are the **key** points:',
        '- Manifest-driven archive',
        '- Automatic `workspaceId` rebinding',
        '',
        '```js',
        'const ok = true',
        '```',
        '',
        '| Step | Status |',
        '| --- | --- |',
        '| Zip | Done |',
      ].join('\n'),
    },
  ],
}

test('Markdown export preserves speaker labels, timestamps, headings, and code blocks', () => {
  const md = formatConversationMarkdown(SAMPLE_TRANSCRIPT)
  assert.match(md, /^# Architect/m)
  assert.match(md, /## You \(2026-01-15T11:55:00\.000Z\)/)
  assert.match(md, /## Architect \(2026-01-15T11:56:00\.000Z\)/)
  assert.match(md, /## Plan Overview/)
  assert.match(md, /```js/)
})

test('JSON export produces structured machine-readable payload', () => {
  const raw = formatConversationJson(SAMPLE_TRANSCRIPT)
  const parsed = JSON.parse(raw)
  assert.equal(parsed.format, 'ds-bot-conversation-v1')
  assert.equal(parsed.target.id, 'bot-architect')
  assert.equal(parsed.messageCount, 2)
  assert.equal(parsed.messages[1].speaker, 'Architect')
})

test('Word (.docx) export generates valid OOXML archive with headings, lists, code, and tables', () => {
  const docx = buildConversationDocx(SAMPLE_TRANSCRIPT)
  assert.ok(Buffer.isBuffer(docx))
  const entries = readZipBuffer(docx)
  assert.ok(entries.has('[Content_Types].xml'))
  assert.ok(entries.has('_rels/.rels'))
  assert.ok(entries.has('word/document.xml'))
  assert.ok(entries.has('word/styles.xml'))

  const docXml = entries.get('word/document.xml').toString('utf8')
  assert.match(docXml, /Architect/)
  assert.match(docXml, /Plan Overview/)
  assert.match(docXml, /const ok = true/)
  assert.match(docXml, /<w:tbl>/)
})

test('formatConversationExport handles md, json, and docx formats', () => {
  const md = formatConversationExport(SAMPLE_TRANSCRIPT, 'md')
  assert.equal(md.format, 'md')
  assert.equal(md.mime, 'text/markdown; charset=utf-8')

  const json = formatConversationExport(SAMPLE_TRANSCRIPT, 'json')
  assert.equal(json.format, 'json')

  const docx = formatConversationExport(SAMPLE_TRANSCRIPT, 'docx')
  assert.equal(docx.format, 'docx')
  assert.equal(docx.mime, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
})

test('host exportConversation supports single bot, group, and bulk all zip export', async () => {
  const fakeRt = {
    state: {
      bots: {
        'bot-1': { id: 'bot-1', name: 'Coder', model: 'deepseek-chat', parts: ['part-1'] },
      },
      rooms: {
        'room-1': { id: 'room-1', name: 'Team Chat', members: ['bot-1'] },
      },
    },
    home: '/nonexistent-ds-bot-test-home',
    chatPage: async () => ({
      items: [
        { role: 'user', text: 'Hello Coder', at: '2026-01-15T10:00:00Z' },
        { role: 'assistant', text: 'Hi there!', at: '2026-01-15T10:00:05Z' },
      ],
    }),
    mobileEndpoint: async (name) => {
      if (name === 'room-chat') {
        return {
          entries: [
            { role: 'user', who: 'User', text: 'Status update?', at: '2026-01-15T10:05:00Z' },
            { role: 'assistant', who: 'bot-1', text: 'All green.', at: '2026-01-15T10:05:02Z' },
          ],
        }
      }
      return null
    },
  }

  const botMd = await exportConversation(fakeRt, { targetId: 'bot-1', kind: 'bot', format: 'md' })
  assert.match(botMd.filename, /\.md$/)
  assert.match(botMd.bytes.toString('utf8'), /Hello Coder/)

  const groupDocx = await exportConversation(fakeRt, { targetId: 'room-1', kind: 'group', format: 'docx' })
  assert.match(groupDocx.filename, /\.docx$/)
  const groupZip = readZipBuffer(groupDocx.bytes)
  assert.ok(groupZip.has('word/document.xml'))

  const allZip = await exportConversation(fakeRt, { targetId: 'all', format: 'json' })
  assert.match(allZip.filename, /\.zip$/)
  const bulkEntries = readZipBuffer(allZip.bytes)
  assert.equal(bulkEntries.size, 2)
  assert.ok([...bulkEntries.keys()].some(k => k.startsWith('bots/')))
  assert.ok([...bulkEntries.keys()].some(k => k.startsWith('groups/')))
})
