// Zero-dependency Word (.docx) OOXML generator for conversation exports.
// Converts Markdown turns (headings, lists, code blocks, tables, inline formatting,
// and links) into a standards-compliant Office Open XML WordprocessingML archive.
import { createZipBuffer } from './zip.js'

// Strip XML 1.0 illegal control characters and escape XML special entities.
function xmlEscape(raw) {
  return String(raw ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function textRun(text, opts = {}) {
  const props = []
  if (opts.code) {
    props.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/>')
  }
  if (opts.bold) props.push('<w:b/>')
  if (opts.italic) props.push('<w:i/>')
  if (opts.color) props.push(`<w:color w:val="${opts.color}"/>`)
  const size = opts.size ?? (opts.code ? 19 : null)
  if (size !== null) props.push(`<w:sz w:val="${size}"/>`)
  if (opts.code) {
    props.push('<w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/>')
  }
  const rPr = props.length > 0 ? `<w:rPr>${props.join('')}</w:rPr>` : ''
  return `<w:r>${rPr}<w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r>`
}

// Parse basic inline Markdown (`code`, **bold**, *italic*, [label](url)) into OOXML runs.
function inlineRuns(line) {
  const runs = []
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\))/g
  let cursor = 0
  let match
  while ((match = pattern.exec(line)) !== null) {
    if (match.index > cursor) {
      runs.push(textRun(line.slice(cursor, match.index)))
    }
    const token = match[0]
    if (token.startsWith('`') && token.endsWith('`')) {
      runs.push(textRun(token.slice(1, -1), { code: true }))
    } else if (token.startsWith('**') && token.endsWith('**')) {
      runs.push(textRun(token.slice(2, -2), { bold: true }))
    } else if (token.startsWith('*') && token.endsWith('*')) {
      runs.push(textRun(token.slice(1, -1), { italic: true }))
    } else if (match[2] !== undefined && match[3] !== undefined) {
      runs.push(textRun(`${match[2]} (${match[3]})`, { color: '1D4ED8' }))
    }
    cursor = match.index + token.length
  }
  if (cursor < line.length) {
    runs.push(textRun(line.slice(cursor)))
  }
  if (runs.length === 0) runs.push(textRun(''))
  return runs.join('')
}

function paragraph(runsXml, opts = {}) {
  const pPr = []
  if (opts.style) pPr.push(`<w:pStyle w:val="${opts.style}"/>`)
  if (opts.leftBorder) {
    pPr.push(`<w:pBdr><w:left w:val="single" w:sz="12" w:space="8" w:color="${opts.leftBorder}"/></w:pBdr>`)
  }
  if (opts.shading) {
    pPr.push(`<w:shd w:val="clear" w:color="auto" w:fill="${opts.shading}"/>`)
  }
  if (opts.spacingBefore !== undefined || opts.spacingAfter !== undefined) {
    const attrs = []
    if (opts.spacingBefore !== undefined) attrs.push(`w:before="${opts.spacingBefore}"`)
    if (opts.spacingAfter !== undefined) attrs.push(`w:after="${opts.spacingAfter}"`)
    pPr.push(`<w:spacing ${attrs.join(' ')}/>`)
  }
  if (opts.indentLeft !== undefined) {
    pPr.push(`<w:ind w:left="${opts.indentLeft}"/>`)
  }
  const pPrXml = pPr.length > 0 ? `<w:pPr>${pPr.join('')}</w:pPr>` : ''
  return `<w:p>${pPrXml}${runsXml}</w:p>`
}

function renderCodeBlock(lines, language) {
  const blocks = []
  if (language) {
    blocks.push(paragraph(textRun(language, { bold: true, color: '64748B', size: 17 }), {
      spacingBefore: 100,
      spacingAfter: 20,
      shading: 'F1F5F9',
      indentLeft: 240,
    }))
  }
  for (let i = 0; i < lines.length; i += 1) {
    blocks.push(paragraph(textRun(lines[i], { code: true }), {
      spacingBefore: !language && i === 0 ? 100 : 0,
      spacingAfter: i === lines.length - 1 ? 120 : 0,
      shading: 'F8FAFC',
      indentLeft: 240,
    }))
  }
  return blocks
}

function renderTable(rows) {
  const trXml = rows.map((cells, rowIdx) => {
    const tcXml = cells.map((cell) => {
      const fill = rowIdx === 0 ? '<w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/>' : ''
      const content = rowIdx === 0 ? textRun(cell, { bold: true }) : inlineRuns(cell)
      return `<w:tc><w:tcPr>${fill}<w:tcMar><w:top w:w="60" w:type="dxa"/><w:bottom w:w="60" w:type="dxa"/><w:left w:w="100" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tcMar></w:tcPr>${paragraph(content, { spacingAfter: 0 })}</w:tc>`
    }).join('')
    return `<w:tr>${tcXml}</w:tr>`
  }).join('')
  return `<w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:left w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:right w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="E2E8F0"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="E2E8F0"/></w:tblBorders></w:tblPr>${trXml}</w:tbl>`
}

function parseTableRow(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return trimmed.split('|').map(cell => cell.trim())
}

function isTableDivider(line) {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line)
}

function markdownToBlocks(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n')
  const blocks = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()

    // Fenced code block
    const fence = /^```([^\s`]*)/.exec(trimmed)
    if (fence !== null) {
      const lang = fence[1] || ''
      const codeLines = []
      i += 1
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i])
        i += 1
      }
      if (i < lines.length) i += 1
      blocks.push(...renderCodeBlock(codeLines, lang))
      continue
    }

    // Blank line
    if (trimmed === '') {
      i += 1
      continue
    }

    // Heading (# .. ####)
    const heading = /^(#{1,4})\s+(.+)$/.exec(trimmed)
    if (heading !== null) {
      const level = Math.min(4, heading[1].length)
      blocks.push(paragraph(inlineRuns(heading[2]), {
        style: `Heading${level}`,
        spacingBefore: 160,
        spacingAfter: 80,
      }))
      i += 1
      continue
    }

    // Markdown table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableDivider(lines[i + 1])) {
      const rows = [parseTableRow(trimmed)]
      i += 2
      while (i < lines.length && lines[i].trim().includes('|') && lines[i].trim() !== '') {
        rows.push(parseTableRow(lines[i]))
        i += 1
      }
      blocks.push(renderTable(rows))
      continue
    }

    // Blockquote
    if (trimmed.startsWith('> ')) {
      blocks.push(paragraph(inlineRuns(trimmed.slice(2)), {
        indentLeft: 360,
        leftBorder: '94A3B8',
        spacingBefore: 40,
        spacingAfter: 60,
      }))
      i += 1
      continue
    }

    // Unordered or ordered list item
    const bullet = /^[-*+]\s+(.+)$/.exec(trimmed)
    if (bullet !== null) {
      blocks.push(paragraph(`${textRun('• ')}${inlineRuns(bullet[1])}`, {
        indentLeft: 360,
        spacingBefore: 20,
        spacingAfter: 40,
      }))
      i += 1
      continue
    }
    const ordered = /^(\d+\.)\s+(.+)$/.exec(trimmed)
    if (ordered !== null) {
      blocks.push(paragraph(`${textRun(`${ordered[1]} `)}${inlineRuns(ordered[2])}`, {
        indentLeft: 360,
        spacingBefore: 20,
        spacingAfter: 40,
      }))
      i += 1
      continue
    }

    // Regular paragraph
    blocks.push(paragraph(inlineRuns(line), { spacingAfter: 100 }))
    i += 1
  }

  return blocks
}

const CONTENT_TYPES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
</Types>`

const ROOT_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
</Relationships>`

const DOC_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`

const STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        <w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/>
        <w:sz w:val="22"/>
        <w:color w:val="1E293B"/>
      </w:rPr>
    </w:rPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:styleId="Title">
    <w:name w:val="Title"/>
    <w:rPr><w:b/><w:sz w:val="40"/><w:color w:val="0F172A"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:rPr><w:b/><w:sz w:val="32"/><w:color w:val="0F172A"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/>
    <w:rPr><w:b/><w:sz w:val="26"/><w:color w:val="1E293B"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading3">
    <w:name w:val="heading 3"/>
    <w:rPr><w:b/><w:sz w:val="24"/><w:color w:val="334155"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading4">
    <w:name w:val="heading 4"/>
    <w:rPr><w:b/><w:sz w:val="22"/><w:color w:val="475569"/></w:rPr>
  </w:style>
</w:styles>`

/**
 * Build a valid Word `.docx` Buffer from a conversation transcript object:
 * `{ title, exportedAt, kind, messages: [{ speaker, role, timestamp, text }] }`.
 */
export function buildConversationDocx(transcript) {
  const title = String(transcript?.title ?? 'DS Bot Conversation')
  const exportedAt = String(transcript?.exportedAt ?? new Date().toISOString())
  const messages = Array.isArray(transcript?.messages) ? transcript.messages : []

  const bodyBlocks = [
    paragraph(textRun(title, { bold: true, size: 40, color: '0F172A' }), {
      style: 'Title',
      spacingAfter: 80,
    }),
    paragraph(
      textRun(`Exported from DS Bot · ${exportedAt} · ${messages.length} message${messages.length === 1 ? '' : 's'}`, {
        color: '64748B',
        size: 19,
      }),
      { spacingAfter: 240 },
    ),
  ]

  for (const msg of messages) {
    const speaker = String(msg?.speaker || msg?.role || 'Unknown')
    const ts = msg?.timestamp ? ` · ${msg.timestamp}` : ''
    bodyBlocks.push(
      paragraph(
        `${textRun(speaker, { bold: true, color: '004AC6', size: 24 })}${ts ? textRun(ts, { color: '64748B', size: 18 }) : ''}`,
        { style: 'Heading2', spacingBefore: 200, spacingAfter: 80 },
      ),
    )
    const contentBlocks = markdownToBlocks(msg?.text ?? '')
    const attachments = Array.isArray(msg?.attachments) ? msg.attachments : []
    const attachmentBlocks = attachments.map((att) => {
      const label = att?.name || att?.path || att?.attachmentId || 'attachment'
      const kindLabel = att?.kind === 'image' ? 'Image' : att?.kind === 'deliverable' ? 'Deliverable' : 'File'
      return paragraph(`${textRun('• ')}${textRun(`[${kindLabel}] ${label}`, { color: '475569' })}`, {
        indentLeft: 360,
        spacingBefore: 20,
        spacingAfter: 40,
      })
    })
    if (contentBlocks.length === 0 && attachmentBlocks.length === 0) {
      bodyBlocks.push(paragraph(textRun('(empty)', { italic: true, color: '94A3B8' }), { spacingAfter: 100 }))
    } else {
      bodyBlocks.push(...contentBlocks, ...attachmentBlocks)
    }
  }

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${bodyBlocks.join('\n    ')}
    <w:sectPr>
      <w:pgSz w:w="12240" w:h="15840"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`

  const coreXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>${xmlEscape(title)}</dc:title>
  <dc:creator>DS Bot</dc:creator>
  <dcterms:created xsi:type="dcterms:W3CDTF">${xmlEscape(exportedAt)}</dcterms:created>
</cp:coreProperties>`

  return createZipBuffer([
    { name: '[Content_Types].xml', data: CONTENT_TYPES_XML },
    { name: '_rels/.rels', data: ROOT_RELS_XML },
    { name: 'word/document.xml', data: documentXml },
    { name: 'word/_rels/document.xml.rels', data: DOC_RELS_XML },
    { name: 'word/styles.xml', data: STYLES_XML },
    { name: 'docProps/core.xml', data: coreXml },
  ])
}
