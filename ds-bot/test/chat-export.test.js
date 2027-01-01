import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readZipBuffer } from '../src/host/zip.js'
import { buildConversationDocx } from '../src/host/docx.js'
import {
  extractContentAttachments,
  extractItemAttachments,
  formatConversationMarkdown,
  formatConversationJson,
  formatConversationExport,
  normalizeGroupLedgerRows,
} from '../src/host/chat-export-format.js'
import { collectGroupTranscript, exportConversation } from '../src/host/chat-export.js'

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

test('Word (.docx) export emits w:pPr and w:rPr child elements in ISO/IEC 29500-1 schema order', () => {
  const transcript = {
    ...SAMPLE_TRANSCRIPT,
    messages: [
      {
        role: 'assistant',
        speaker: 'Architect',
        timestamp: '2026-01-15T11:56:00.000Z',
        text: [
          '> Quoted insight with **bold** and `inline()`',
          '',
          '```js',
          'const ordered = true',
          '```',
        ].join('\n'),
      },
    ],
  }
  const docx = buildConversationDocx(transcript)
  const docXml = readZipBuffer(docx).get('word/document.xml').toString('utf8')

  const pPrOrder = ['pStyle', 'pBdr', 'shd', 'spacing', 'ind']
  const pPrMatches = [...docXml.matchAll(/<w:pPr>([\s\S]*?)<\/w:pPr>/g)]
  assert.ok(pPrMatches.length > 0, 'document.xml must contain w:pPr elements')
  let sawCodeBlockPPr = false
  let sawQuotePPr = false
  for (const [, inner] of pPrMatches) {
    const tags = [...inner.matchAll(/<w:(pStyle|pBdr|shd|spacing|ind)\b/g)].map(m => m[1])
    if (tags.includes('shd') && tags.includes('spacing') && tags.includes('ind')) sawCodeBlockPPr = true
    if (tags.includes('pBdr') && tags.includes('spacing') && tags.includes('ind')) sawQuotePPr = true
    for (let i = 1; i < tags.length; i += 1) {
      assert.ok(
        pPrOrder.indexOf(tags[i - 1]) < pPrOrder.indexOf(tags[i]),
        `w:pPr child order invalid (${tags.join(' -> ')}) in <w:pPr>${inner}</w:pPr>`,
      )
    }
  }
  assert.equal(sawCodeBlockPPr, true, 'must verify fenced code block w:pPr order')
  assert.equal(sawQuotePPr, true, 'must verify blockquote w:pPr order')

  const rPrOrder = ['rFonts', 'b', 'i', 'color', 'sz', 'shd']
  const rPrMatches = [...docXml.matchAll(/<w:rPr>([\s\S]*?)<\/w:rPr>/g)]
  assert.ok(rPrMatches.length > 0, 'document.xml must contain w:rPr elements')
  for (const [, inner] of rPrMatches) {
    const tags = [...inner.matchAll(/<w:(rFonts|b|i|color|sz|shd)\b/g)].map(m => m[1])
    for (let i = 1; i < tags.length; i += 1) {
      assert.ok(
        rPrOrder.indexOf(tags[i - 1]) < rPrOrder.indexOf(tags[i]),
        `w:rPr child order invalid (${tags.join(' -> ')}) in <w:rPr>${inner}</w:rPr>`,
      )
    }
  }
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

test('host exportConversation paginates real chatPage and room-chat item shapes and skips events', async () => {
  const botCalls = []
  const roomCalls = []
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
    // Real parts.js chatPage(botId, cursor, false) contract: { sessionId, items, cursor }
    chatPage: async (botId, cursor) => {
      botCalls.push({ botId, cursor })
      if (!cursor) {
        return {
          sessionId: 'part-1',
          cursor: 'bot-page-1',
          items: [
            { kind: 'divider', text: 'Part 2' },
            { kind: 'user', text: 'Second question', at: 1736935210000 },
            { kind: 'bot', text: 'Second answer', at: 1736935215000 },
          ],
        }
      }
      return {
        sessionId: 'part-1',
        cursor: null,
        items: [
          { kind: 'user', text: 'Hello Coder', at: 1736935200000 },
          { kind: 'bot', text: 'Hi there!', at: 1736935205000 },
        ],
      }
    },
    // Real mobile.js room-chat contract: { roomId, items, cursor } with kind: 'user' | 'bot' | 'event'
    mobileEndpoint: async (name, params) => {
      if (name === 'room-chat') {
        roomCalls.push(params)
        if (!params?.cursor) {
          return {
            roomId: 'room-1',
            cursor: 'room-page-1',
            items: [
              { kind: 'event', text: 'Coder joined', at: 1736935501000 },
              { kind: 'bot', who: 'bot-1', name: 'Coder', text: 'All green.', at: 1736935502000 },
            ],
          }
        }
        return {
          roomId: 'room-1',
          cursor: null,
          items: [
            { kind: 'user', who: 'user', text: 'Status update?', at: 1736935500000 },
          ],
        }
      }
      return null
    },
  }

  const botMd = await exportConversation(fakeRt, { targetId: 'bot-1', kind: 'bot', format: 'md' })
  assert.equal(botCalls.length, 2, 'chatPage must paginate backwards via page.cursor')
  assert.match(botMd.filename, /\.md$/)
  const botText = botMd.bytes.toString('utf8')
  assert.match(botText, /Hello Coder/)
  assert.match(botText, /Second answer/)
  assert.ok(botText.indexOf('Hello Coder') < botText.indexOf('Second question'), 'older page must appear before newer page')
  assert.doesNotMatch(botText, /Part 2/, 'divider items must be skipped')

  const groupJson = await exportConversation(fakeRt, { targetId: 'room-1', kind: 'group', format: 'json' })
  assert.equal(roomCalls.length, 2, 'room-chat must paginate backwards via page.cursor')
  const parsedGroup = JSON.parse(groupJson.bytes.toString('utf8'))
  assert.equal(parsedGroup.messages.length, 2, 'event items must be skipped')
  assert.equal(parsedGroup.messages[0].role, 'user')
  assert.equal(parsedGroup.messages[0].speaker, 'User')
  assert.equal(parsedGroup.messages[0].text, 'Status update?')
  assert.equal(parsedGroup.messages[1].role, 'assistant')
  assert.equal(parsedGroup.messages[1].speaker, 'Coder')
  assert.equal(parsedGroup.messages[1].text, 'All green.')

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

test('host exportConversation includes kind=answer items as user messages and attributes room.log user rows', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-export-edge-'))
  try {
    mkdirSync(home, { recursive: true })
    // Fallback room.log: rows without kind/who/botId are user messages; rows with who/botId are bot messages.
    const fakeRt = {
      state: {
        bots: {
          'bot-q': { id: 'bot-q', name: 'Advisor', parts: ['p1'] },
        },
        rooms: {
          'room-log': {
            id: 'room-log',
            name: 'Fallback Room',
            members: ['bot-q'],
            log: [
              { text: 'User prompt without who/kind', at: 1736935600000 },
              { who: 'bot-q', name: 'Advisor', text: 'Bot reply in room.log', at: 1736935605000 },
            ],
          },
        },
      },
      home,
      chatPage: async () => ({
        sessionId: 'p1',
        cursor: null,
        items: [
          { kind: 'bot', text: 'Which mode do you prefer?', at: 1736935100000 },
          {
            kind: 'answer',
            questions: [{ id: 'q1', question: 'Restore mode' }],
            answers: [{ id: 'q1', selected: ['Merge'] }],
            at: 1736935105000,
          },
          { kind: 'answer', text: 'Confirmed via handoff', at: 1736935110000 },
        ],
      }),
      // No mobileEndpoint so collectGroupTranscript falls back to room.log.
    }

    const botJson = await exportConversation(fakeRt, { targetId: 'bot-q', kind: 'bot', format: 'json' })
    const botParsed = JSON.parse(botJson.bytes.toString('utf8'))
    assert.equal(botParsed.messages.length, 3)
    assert.equal(botParsed.messages[1].role, 'user')
    assert.match(botParsed.messages[1].text, /Restore mode\nAnswer: Merge/)
    assert.equal(botParsed.messages[2].role, 'user')
    assert.equal(botParsed.messages[2].text, 'Confirmed via handoff')

    const groupJson = await exportConversation(fakeRt, { targetId: 'room-log', kind: 'group', format: 'json' })
    const groupParsed = JSON.parse(groupJson.bytes.toString('utf8'))
    assert.equal(groupParsed.messages.length, 2)
    assert.equal(groupParsed.messages[0].role, 'user')
    assert.equal(groupParsed.messages[0].speaker, 'User')
    assert.equal(groupParsed.messages[0].text, 'User prompt without who/kind')
    assert.equal(groupParsed.messages[1].role, 'assistant')
    assert.equal(groupParsed.messages[1].speaker, 'Advisor')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('host exportConversation preserves attachments/deliverables, errors on pagination cap, isolates bulk errors, and propagates room-chat failures', async () => {
  // 1. Attachments and deliverables are preserved in Markdown and JSON.
  const attachRt = {
    state: {
      bots: { 'bot-a': { id: 'bot-a', name: 'Designer', parts: ['p1'] } },
      rooms: {},
    },
    home: '/nonexistent-ds-bot-attach-home',
    chatPage: async () => ({
      sessionId: 'p1',
      cursor: null,
      items: [
        {
          kind: 'user',
          text: '',
          images: [{ name: 'mockup.png', mime: 'image/png' }],
          at: 1736935100000,
        },
        {
          kind: 'deliverables',
          files: [{ name: 'report.pdf', path: 'out/report.pdf', size: 1024 }],
          at: 1736935105000,
        },
      ],
    }),
  }
  const mdRes = await exportConversation(attachRt, { targetId: 'bot-a', kind: 'bot', format: 'md' })
  const mdText = mdRes.bytes.toString('utf8')
  assert.equal((mdText.match(/mockup\.png/g) ?? []).length, 1, 'image attachment must not be duplicated in Markdown')
  assert.equal((mdText.match(/report\.pdf/g) ?? []).length, 1, 'deliverable attachment must not be duplicated in Markdown')
  assert.match(mdText, /^- \[Image\] mockup\.png$/m)
  assert.match(mdText, /^- \[Deliverable\] report\.pdf$/m)
  assert.doesNotMatch(mdText, /\[Image: mockup\.png\]/)
  assert.doesNotMatch(mdText, /\[Deliverable: report\.pdf\]/)

  const jsonRes = await exportConversation(attachRt, { targetId: 'bot-a', kind: 'bot', format: 'json' })
  const jsonParsed = JSON.parse(jsonRes.bytes.toString('utf8'))
  assert.equal(jsonParsed.messages.length, 2)
  assert.equal(jsonParsed.messages[0].text, '')
  assert.equal(jsonParsed.messages[0].attachments[0].name, 'mockup.png')
  assert.equal(jsonParsed.messages[1].text, '')
  assert.equal(jsonParsed.messages[1].attachments[0].name, 'report.pdf')

  const docxRes = await exportConversation(attachRt, { targetId: 'bot-a', kind: 'bot', format: 'docx' })
  const docxXml = readZipBuffer(docxRes.bytes).get('word/document.xml').toString('utf8')
  assert.equal((docxXml.match(/mockup\.png/g) ?? []).length, 1, 'image attachment must appear once in DOCX')
  assert.equal((docxXml.match(/report\.pdf/g) ?? []).length, 1, 'deliverable attachment must appear once in DOCX')
  assert.match(docxXml, /\[Image\] mockup\.png/)
  assert.match(docxXml, /\[Deliverable\] report\.pdf/)
  assert.doesNotMatch(docxXml, /\(empty\)/)

  // 2. Pagination safety cap throws instead of silently truncating.
  let pageCount = 0
  const endlessRt = {
    state: { bots: { 'bot-loop': { id: 'bot-loop', name: 'Loop', parts: ['p1'] } }, rooms: {} },
    home: '/nonexistent',
    chatPage: async () => ({
      sessionId: 'p1',
      cursor: `next-${++pageCount}`,
      items: [{ kind: 'user', text: `msg-${pageCount}`, at: 1736935100000 + pageCount }],
    }),
  }
  await assert.rejects(
    () => exportConversation(endlessRt, { targetId: 'bot-loop', kind: 'bot', format: 'json', maxPages: 3 }),
    /pagination safety limit/i,
  )

  // 3. room-chat error must propagate instead of silently falling back to room.log.
  const brokenRoomRt = {
    state: {
      bots: {},
      rooms: {
        'room-err': {
          id: 'room-err',
          name: 'BrokenRoom',
          members: [],
          log: [{ text: 'stale fallback', at: 1736935100000 }],
        },
      },
    },
    home: '/nonexistent',
    mobileEndpoint: async () => { throw new Error('ledger disk I/O failure') },
  }
  await assert.rejects(
    () => exportConversation(brokenRoomRt, { targetId: 'room-err', kind: 'group', format: 'json' }),
    /ledger disk I\/O failure/i,
  )

  // 4. Bulk 'all' export isolates a failing conversation into errors + _export-errors.json.
  const mixedRt = {
    state: {
      bots: {
        'bot-ok': { id: 'bot-ok', name: 'Healthy', parts: ['p1'] },
        'bot-bad': { id: 'bot-bad', name: 'Broken', parts: ['p2'] },
      },
      rooms: {},
    },
    home: '/nonexistent',
    chatPage: async (botId) => {
      if (botId === 'bot-bad') throw new Error('corrupt session')
      return {
        sessionId: 'p1',
        cursor: null,
        items: [{ kind: 'user', text: 'hello', at: 1736935100000 }],
      }
    },
  }
  const bulk = await exportConversation(mixedRt, { targetId: 'all', format: 'json' })
  assert.equal(bulk.conversationCount, 1)
  assert.equal(bulk.errors.length, 1)
  assert.equal(bulk.errors[0].id, 'bot-bad')
  const bulkEntries = readZipBuffer(bulk.bytes)
  assert.ok(bulkEntries.has('_export-errors.json'))
  const errReport = JSON.parse(bulkEntries.get('_export-errors.json').toString('utf8'))
  assert.equal(errReport.errors[0].id, 'bot-bad')
})

test('collectGroupTranscript room.log fallback skips eventSource, lifecycle event, and duplicate session mirror rows while preserving unique session:true user rows', async () => {
  const rt = {
    state: {
      bots: { 'bot-a': { id: 'bot-a', name: 'Alice' } },
      rooms: {
        'room-fallback': {
          id: 'room-fallback',
          name: 'FallbackRoom',
          log: [
            { who: 'User', text: 'User opener', session: true, time: 1736935100000 },
            { eventSource: true, sourceName: 'Watch', text: 'System watch trigger', time: 1736935101000 },
            { event: 'member-joined', text: 'Alice joined', time: 1736935102000 },
            { session: true, botId: 'bot-a', rpcId: 'rpc-1', text: 'Mirrored duplicate text', time: 1736935103000 },
            { botId: 'bot-a', rpcId: 'rpc-1', text: 'Alice reply', time: 1736935104000 },
          ],
        },
      },
    },
    roomOf: id => rt.state.rooms[id],
  }
  const transcript = await collectGroupTranscript(rt, 'room-fallback')
  assert.deepEqual(
    transcript.messages.map(m => ({ role: m.role, speaker: m.speaker, text: m.text })),
    [
      { role: 'user', speaker: 'User', text: 'User opener' },
      { role: 'assistant', speaker: 'Alice', text: 'Alice reply' },
    ],
  )
})

test('shared pure helpers normalize group ledger rows and attachments consistently', () => {
  const bots = { 'bot-a': { id: 'bot-a', name: 'Alice' } }
  const rows = [
    { seq: 1, text: 'Draft user prompt', time: 1736935100000 },
    { seq: 2, event: 'supersede', targetSeq: 1 },
    { seq: 3, text: 'Final user prompt', fileRefs: [{ name: 'spec.md', bytes: 120 }], time: 1736935101000 },
    { seq: 4, eventSource: true, text: 'Cron trigger', time: 1736935102000 },
    { seq: 5, session: true, botId: 'bot-a', text: 'Session mirror', time: 1736935103000 },
    { seq: 6, botId: 'bot-a', text: 'Alice answer', imageRefs: [{ name: 'chart.png', mime: 'image/png' }], time: 1736935104000 },
  ]
  const normalized = normalizeGroupLedgerRows(rows, bots)
  assert.equal(normalized.length, 2)
  assert.equal(normalized[0].role, 'user')
  assert.equal(normalized[0].text, 'Final user prompt')
  assert.deepEqual(normalized[0].attachments, [{ kind: 'file', name: 'spec.md', bytes: 120 }])
  assert.equal(normalized[1].role, 'assistant')
  assert.equal(normalized[1].speaker, 'Alice')
  assert.deepEqual(normalized[1].attachments, [{ kind: 'image', name: 'chart.png', mime: 'image/png' }])

  assert.deepEqual(
    extractContentAttachments([
      { type: 'image', attachment: { name: 'photo.jpg', mediaType: 'image/jpeg', attachmentId: 'img-1' } },
      { type: 'file', attachment: { name: 'notes.txt', path: '/tmp/notes.txt', bytes: 42 } },
    ]),
    [
      { kind: 'image', name: 'photo.jpg', mime: 'image/jpeg', attachmentId: 'img-1' },
      { kind: 'file', name: 'notes.txt', path: '/tmp/notes.txt', bytes: 42 },
    ],
  )
  assert.deepEqual(
    extractItemAttachments({ kind: 'deliverables', files: [{ name: 'out.pdf', path: '/tmp/out.pdf', bytes: 99 }] }),
    [{ kind: 'deliverable', name: 'out.pdf', path: '/tmp/out.pdf', bytes: 99 }],
  )

  // Verify redactAttachmentMeta receives full attachment objects (preserving technical fields)
  // and redactText fallback redacts string fields when redactAttachmentMeta is omitted.
  const secretRows = [
    {
      seq: 10,
      botId: 'bot-a',
      text: 'Attached SECRET_123',
      presented: [{ name: 'SECRET_123.pdf', path: '/tmp/SECRET_123/out.pdf', description: 'Contains SECRET_123', attachmentId: 'att-SECRET_123', mime: 'application/pdf' }],
      time: 1736935105000,
    },
  ]
  const seenObjects = []
  const maskedViaMeta = normalizeGroupLedgerRows(secretRows, bots, {
    redactText: value => value.replace(/SECRET_123/g, '[secret]'),
    redactAttachmentMeta: (att) => {
      seenObjects.push(att)
      if (!att || typeof att !== 'object') return att
      return {
        ...att,
        name: att.name?.replace(/SECRET_123/g, '[secret]'),
        path: att.path?.replace(/SECRET_123/g, '[secret]'),
        description: att.description?.replace(/SECRET_123/g, '[secret]'),
      }
    },
  })
  assert.equal(seenObjects.length, 1)
  assert.equal(typeof seenObjects[0], 'object')
  assert.deepEqual(maskedViaMeta[0].attachments, [
    {
      kind: 'deliverable',
      name: '[secret].pdf',
      path: '/tmp/[secret]/out.pdf',
      description: 'Contains [secret]',
      attachmentId: 'att-SECRET_123',
      mime: 'application/pdf',
    },
  ])

  const maskedViaTextOnly = normalizeGroupLedgerRows(secretRows, bots, {
    redactText: value => value.replace(/SECRET_123/g, '[secret]'),
  })
  assert.deepEqual(maskedViaTextOnly[0].attachments, [
    {
      kind: 'deliverable',
      name: '[secret].pdf',
      path: '/tmp/[secret]/out.pdf',
      description: 'Contains [secret]',
      attachmentId: 'att-SECRET_123',
      mime: 'application/pdf',
    },
  ])
})

test('exportConversation passes deliverables:true, resolves whole.file text without roomFileTextMask in 1:1 Bot chat, and preserves raw ledger attachment metadata', async () => {
  let receivedOpts = null
  const rt = {
    state: {
      bots: { 'bot-1': { id: 'bot-1', name: 'Helper' } },
      rooms: {},
    },
    botOf: id => rt.state.bots[id],
    chatPage: (_botId, _cursor, _steps, opts) => {
      receivedOpts = opts
      return {
        items: [
          {
            kind: 'bot',
            text: 'Truncated preview...',
            whole: { file: { name: 'full-reply.txt', path: '/tmp/full-reply.txt' } },
            files: [{ path: '/tmp/report.pdf', description: 'Monthly report', seq: 7, index: 0 }],
            time: 1736935200000,
          },
        ],
        next: null,
      }
    },
    roomFileTextMask: () => (s => s.replace('SECRET_VAL', '[secret]')),
    fileText: async (_file, _opts, mask) => {
      const raw = 'Full expanded text with SECRET_VAL inside'
      return { text: typeof mask === 'function' ? mask(raw) : raw }
    },
  }

  const res = await exportConversation(rt, { targetId: 'bot-1', kind: 'bot', format: 'json' })
  assert.deepEqual(receivedOpts, { deliverables: true })
  const payload = JSON.parse(res.bytes.toString('utf8'))
  assert.equal(payload.messages.length, 1)
  assert.equal(payload.messages[0].text, 'Full expanded text with SECRET_VAL inside')
  assert.deepEqual(payload.messages[0].attachments, [
    { kind: 'deliverable', name: 'report.pdf', path: '/tmp/report.pdf', seq: 7, index: 0 },
  ])

  // Raw group ledger shape (mediaType, attachmentId, presented path without name)
  const rawAtt = extractItemAttachments({
    images: [{ attachmentId: 'i1', name: 'shot.png', mediaType: 'image/png', bytes: 34 }],
    files: [{ attachmentId: 'f1', name: 'build.log', mediaType: 'text/plain', bytes: 12 }],
    presented: [{ path: '/work/output/summary.pdf', description: 'Summary' }],
  })
  assert.deepEqual(rawAtt, [
    { kind: 'image', name: 'shot.png', mime: 'image/png', attachmentId: 'i1' },
    { kind: 'file', name: 'build.log', mime: 'text/plain', bytes: 12, attachmentId: 'f1' },
    { kind: 'deliverable', name: 'summary.pdf', path: '/work/output/summary.pdf', description: 'Summary' },
  ])
})

test('chat export resolves top-level item.file with Infinity max, passes strictHistory to room-chat, and dedupes cross-page requestId', async () => {
  const fileTextCalls = []
  let roomChatCalls = []
  const rt = {
    state: {
      bots: { 'bot-1': { id: 'bot-1', name: 'Helper' } },
      rooms: { 'room-1': { id: 'room-1', name: 'Design', members: ['bot-1'] } },
    },
    botOf: id => rt.state.bots[id],
    roomOf: id => rt.state.rooms[id],
    chatPage: (_botId, cursor) => {
      if (!cursor) {
        return {
          items: [
            { kind: 'user', id: 'inbox:req-1', requestId: 'req-1', text: 'Pending duplicate', time: 1736935201000 },
            { kind: 'post', text: 'Short preview', file: { name: 'post-long.txt', path: '/tmp/post-long.txt' }, time: 1736935202000 },
          ],
          cursor: 'cursor-1',
        }
      }
      return {
        items: [
          { kind: 'user', id: 'durable:1', requestId: 'req-1', text: 'Durable user prompt', time: 1736935200500 },
        ],
        cursor: null,
      }
    },
    roomFileTextMask: () => (s => `[masked] ${s}`),
    fileText: async (file, max, mask) => {
      fileTextCalls.push({ file, max, hasMask: typeof mask === 'function' })
      const raw = 'Complete untruncated post body'
      return { text: typeof mask === 'function' ? mask(raw) : raw, whole: true }
    },
    mobileEndpoint: async (name, body) => {
      if (name === 'room-chat') {
        roomChatCalls.push(body)
        if (!body.cursor) {
          return {
            items: [
              { kind: 'user', id: 'inbox:g-1', requestId: 'g-1', text: 'Pending group msg', time: 1736935301000 },
              { kind: 'post', id: 'g-post-1', botId: 'bot-1', name: 'Alpha', text: 'preview', file: { name: 'group-long.txt' }, time: 1736935302000 },
            ],
            cursor: 'g-cursor-1',
          }
        }
        return {
          items: [
            { kind: 'user', id: 'seq:1', requestId: 'g-1', text: 'Durable group msg', time: 1736935300000 },
          ],
          cursor: null,
        }
      }
      return null
    },
  }

  const botExport = await exportConversation(rt, { targetId: 'bot-1', kind: 'bot', format: 'json' })
  const botPayload = JSON.parse(botExport.bytes.toString('utf8'))
  assert.equal(fileTextCalls.length, 1)
  assert.equal(fileTextCalls[0].max, Infinity, 'fileText must be called with Infinity to avoid 200k truncation')
  assert.equal(fileTextCalls[0].hasMask, false, '1:1 Bot export must not pass roomFileTextMask')
  assert.equal(fileTextCalls[0].file.name, 'post-long.txt')
  assert.deepEqual(
    botPayload.messages.map(m => m.text),
    ['Durable user prompt', 'Complete untruncated post body'],
  )

  const groupTranscript = await collectGroupTranscript(rt, 'room-1')
  assert.ok(roomChatCalls.length === 2)
  assert.ok(roomChatCalls.every(c => c.strictHistory === true), 'room-chat must receive strictHistory: true')
  assert.equal(fileTextCalls.length, 2)
  assert.equal(fileTextCalls[1].hasMask, true, 'Group export must pass roomFileTextMask')
  assert.deepEqual(
    groupTranscript.messages.map(m => m.text),
    ['Durable group msg', '[masked] Complete untruncated post body'],
  )
})

test('host collectGroupTranscript redacts legacy room.log and kind=undefined rows using roomFileTextMask', async () => {
  const mask = s => String(s).replace(/SUPER_SECRET_TOKEN/g, '[redacted]')

  // 1. Legacy room.log fallback (no mobileEndpoint)
  const legacyRt = {
    state: {
      bots: { 'bot-1': { id: 'bot-1', name: 'Alpha' } },
      rooms: {
        'room-legacy': {
          id: 'room-legacy',
          name: 'Legacy Room',
          log: [
            {
              who: 'bot-1',
              text: 'Leaked SUPER_SECRET_TOKEN in text',
              fileRefs: [{ name: 'SUPER_SECRET_TOKEN-notes.txt', path: '/tmp/SUPER_SECRET_TOKEN-notes.txt', attachmentId: 'att-1' }],
              at: 1736935400000,
            },
          ],
        },
      },
    },
    roomFileTextMask: () => mask,
  }
  const legacyTranscript = await collectGroupTranscript(legacyRt, 'room-legacy')
  assert.equal(legacyTranscript.messages.length, 1)
  assert.equal(legacyTranscript.messages[0].text, 'Leaked [redacted] in text')
  assert.equal(legacyTranscript.messages[0].attachments[0].name, '[redacted]-notes.txt')
  assert.equal(legacyTranscript.messages[0].attachments[0].attachmentId, 'att-1')

  // 2. mobileEndpoint returning a legacy row with kind === undefined
  const mixedRt = {
    state: {
      bots: { 'bot-1': { id: 'bot-1', name: 'Alpha' } },
      rooms: { 'room-mixed': { id: 'room-mixed', name: 'Mixed Room' } },
    },
    roomFileTextMask: () => mask,
    mobileEndpoint: async () => ({
      items: [
        {
          who: 'bot-1',
          text: 'Inline legacy SUPER_SECRET_TOKEN',
          fileRefs: [{ name: 'SUPER_SECRET_TOKEN.log', attachmentId: 'att-2' }],
          at: 1736935401000,
        },
      ],
      cursor: null,
    }),
  }
  const mixedTranscript = await collectGroupTranscript(mixedRt, 'room-mixed')
  assert.equal(mixedTranscript.messages.length, 1)
  assert.equal(mixedTranscript.messages[0].text, 'Inline legacy [redacted]')
  assert.equal(mixedTranscript.messages[0].attachments[0].name, '[redacted].log')
  assert.equal(mixedTranscript.messages[0].attachments[0].attachmentId, 'att-2')
})


