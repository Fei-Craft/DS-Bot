// Regression tests for Issue #4989: docxRead / blockText must not leak
// <w:instrText> / <w:delInstrText> field codes, must pick only one branch of
// <mc:AlternateContent>, and must not append pretty-print XML indentation.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { Package } from '../src/office/package.js'
import { docxFields, docxRead } from '../src/office/docx.js'
import { parseXml, prettyXml } from '../src/office/xml.js'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const CLI = join(ROOT, 'office.js')

const NS = [
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"',
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"',
  'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"',
  'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"',
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"',
  'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"',
  'xmlns:v="urn:schemas-microsoft-com:vml"',
  'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"',
].join(' ')

function makeDocx(bodyXml, extraParts = {}) {
  const pkg = new Package()
  pkg.defaults.set('rels', 'application/vnd.openxmlformats-package.relationships+xml')
  pkg.defaults.set('xml', 'application/xml')
  pkg.override('word/document.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml')
  pkg.rels.set('', new Map([
    ['rId1', { id: 'rId1', type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument', target: 'word/document.xml', mode: 'Internal' }],
  ]))
  const docRels = new Map()
  pkg.rels.set('word/document.xml', docRels)

  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${NS}><w:body>${bodyXml}</w:body></w:document>`
  pkg.put('word/document.xml', docXml)

  if (extraParts.headerXml) {
    pkg.override('word/header1.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml')
    docRels.set('rIdH1', { id: 'rIdH1', type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/header', target: 'header1.xml', mode: 'Internal' })
    pkg.put('word/header1.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:hdr ${NS}>${extraParts.headerXml}</w:hdr>`)
  }
  if (extraParts.footnoteXml) {
    pkg.override('word/footnotes.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml')
    docRels.set('rIdFN', { id: 'rIdFN', type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes', target: 'footnotes.xml', mode: 'Internal' })
    pkg.put('word/footnotes.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:footnotes ${NS}><w:footnote w:id="1">${extraParts.footnoteXml}</w:footnote></w:footnotes>`)
  }
  if (extraParts.commentXml) {
    pkg.override('word/comments.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml')
    docRels.set('rIdCM', { id: 'rIdCM', type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments', target: 'comments.xml', mode: 'Internal' })
    pkg.put('word/comments.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:comments ${NS}><w:comment w:id="1" w:author="Ana" w:initials="A">${extraParts.commentXml}</w:comment></w:comments>`)
  }
  pkg.flush()
  return pkg
}

describe('docxRead / blockText (#4989)', () => {
  test('skips <w:instrText> in complex fields while keeping visible <w:t> and docxFields()', () => {
    const pkg = makeDocx(
      `<w:p>`
      + `<w:r><w:t xml:space="preserve">See </w:t></w:r>`
      + `<w:r><w:fldChar w:fldCharType="begin"/></w:r>`
      + `<w:r><w:instrText xml:space="preserve"> HYPERLINK "https://example.com" \\t "_blank" </w:instrText></w:r>`
      + `<w:r><w:fldChar w:fldCharType="separate"/></w:r>`
      + `<w:r><w:t>Example Site</w:t></w:r>`
      + `<w:r><w:fldChar w:fldCharType="end"/></w:r>`
      + `<w:r><w:t xml:space="preserve"> on page </w:t></w:r>`
      + `<w:r><w:fldChar w:fldCharType="begin"/></w:r>`
      + `<w:r><w:instrText xml:space="preserve"> PAGE \\* MERGEFORMAT </w:instrText></w:r>`
      + `<w:r><w:fldChar w:fldCharType="separate"/></w:r>`
      + `<w:r><w:t>3</w:t></w:r>`
      + `<w:r><w:fldChar w:fldCharType="end"/></w:r>`
      + `</w:p>`
      + `<w:p>`
      + `<w:r><w:fldChar w:fldCharType="begin"/></w:r>`
      + `<w:r><w:instrText xml:space="preserve"> XE "Hidden Index Entry" </w:instrText></w:r>`
      + `<w:r><w:fldChar w:fldCharType="end"/></w:r>`
      + `<w:fldSimple w:instr=" NUMPAGES "><w:r><w:t>12</w:t></w:r></w:fldSimple>`
      + `</w:p>`,
    )

    const { blocks } = docxRead(pkg)
    assert.equal(blocks[0].text, 'See Example Site on page 3')
    assert.equal(blocks[1].text, '12')

    const fields = docxFields(pkg)
    assert.equal(fields.length, 4)
    assert.ok(fields.some(f => f.kind === 'complex' && f.instruction.includes('HYPERLINK') && f.result === 'Example Site'))
    assert.ok(fields.some(f => f.kind === 'complex' && f.instruction.includes('PAGE') && f.result === '3'))
    assert.ok(fields.some(f => f.kind === 'simple' && f.instruction.includes('NUMPAGES') && f.result === '12'))
  })

  test('skips <w:delInstrText> in both default and --changes modes while respecting <w:delText>', () => {
    const pkg = makeDocx(
      `<w:p>`
      + `<w:r><w:t xml:space="preserve">Keep </w:t></w:r>`
      + `<w:del w:id="1" w:author="Ana">`
      + `<w:r><w:fldChar w:fldCharType="begin"/></w:r>`
      + `<w:r><w:delInstrText xml:space="preserve"> HYPERLINK "https://old.example" </w:delInstrText></w:r>`
      + `<w:r><w:fldChar w:fldCharType="separate"/></w:r>`
      + `<w:r><w:delText>Old Link</w:delText></w:r>`
      + `<w:r><w:fldChar w:fldCharType="end"/></w:r>`
      + `</w:del>`
      + `<w:r><w:t xml:space="preserve"> end</w:t></w:r>`
      + `</w:p>`
      + `<w:p>`
      + `<w:del w:id="2" w:author="Bo"><w:r><w:delInstrText xml:space="preserve"> REF _Ref123 </w:delInstrText></w:r></w:del>`
      + `<w:moveFrom w:id="3" w:author="Bo"><w:r><w:t>movedText</w:t></w:r><w:r><w:delText>movedDel</w:delText></w:r></w:moveFrom>`
      + `<w:r><w:delText>orphanDelText</w:delText></w:r>`
      + `</w:p>`,
    )

    const clean = docxRead(pkg, { changes: false })
    assert.equal(clean.blocks[0].text, 'Keep  end')
    assert.equal(clean.blocks[1].text, '')

    const tracked = docxRead(pkg, { changes: true })
    assert.equal(tracked.blocks[0].text, 'Keep {-Old Link (Ana)-} end')
    assert.ok(!tracked.blocks[0].text.includes('HYPERLINK'))
    assert.ok(!tracked.blocks[1].text.includes('REF _Ref123'))
    assert.ok(!tracked.blocks[1].text.includes('orphanDelText'))
    assert.match(tracked.blocks[1].text, /\{<movedTextmovedDel \(Bo\)<\}/)
  })

  test('picks only one branch of <mc:AlternateContent> including Choice, Fallback-only, nested, and Word textboxes', () => {
    const pkg = makeDocx(
      // Choice + Fallback (minimal repro from #4989)
      `<w:p><w:r><mc:AlternateContent>`
      + `<mc:Choice Requires="wps"><w:t>Callout Box</w:t></mc:Choice>`
      + `<mc:Fallback><w:t>Callout Box</w:t></mc:Fallback>`
      + `</mc:AlternateContent></w:r></w:p>`
      // Multiple Choices + Fallback: first Choice wins
      + `<w:p><w:r><mc:AlternateContent>`
      + `<mc:Choice Requires="w16"><w:t>First Choice</w:t></mc:Choice>`
      + `<mc:Choice Requires="wps"><w:t>Second Choice</w:t></mc:Choice>`
      + `<mc:Fallback><w:t>Legacy Fallback</w:t></mc:Fallback>`
      + `</mc:AlternateContent></w:r></w:p>`
      // Fallback-only (no Choice)
      + `<w:p><w:r><mc:AlternateContent>`
      + `<mc:Fallback><w:t>Fallback Only</w:t></mc:Fallback>`
      + `</mc:AlternateContent></w:r></w:p>`
      // Nested AlternateContent inside Choice (and ignored nested AlternateContent inside Fallback)
      + `<w:p><w:r><mc:AlternateContent>`
      + `<mc:Choice Requires="wpg">`
      + `<w:t xml:space="preserve">Outer </w:t>`
      + `<mc:AlternateContent>`
      + `<mc:Choice Requires="wps"><w:t>Inner Choice</w:t></mc:Choice>`
      + `<mc:Fallback><w:t>Inner Fallback</w:t></mc:Fallback>`
      + `</mc:AlternateContent>`
      + `</mc:Choice>`
      + `<mc:Fallback>`
      + `<mc:AlternateContent>`
      + `<mc:Choice Requires="v"><w:t>Skipped Outer Fallback</w:t></mc:Choice>`
      + `</mc:AlternateContent>`
      + `</mc:Fallback>`
      + `</mc:AlternateContent></w:r></w:p>`
      // Realistic Word shape textbox with wp:posOffset metadata in Choice and VML textbox in Fallback
      + `<w:p><w:r><mc:AlternateContent>`
      + `<mc:Choice Requires="wps"><w:drawing><wp:anchor>`
      + `<wp:positionH relativeFrom="column"><wp:posOffset>1143000</wp:posOffset></wp:positionH>`
      + `<wp:positionV relativeFrom="paragraph"><wp:posOffset>228600</wp:posOffset></wp:positionV>`
      + `<a:graphic><a:graphicData><wps:wsp><wps:txbx><w:txbxContent>`
      + `<w:p><w:r><w:t>Shape Callout</w:t></w:r></w:p>`
      + `</w:txbxContent></wps:txbx></wps:wsp></a:graphicData></a:graphic>`
      + `</wp:anchor></w:drawing></mc:Choice>`
      + `<mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent>`
      + `<w:p><w:r><w:t>Shape Callout</w:t></w:r></w:p>`
      + `</w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback>`
      + `</mc:AlternateContent></w:r></w:p>`
      // Custom namespace prefix for Markup Compatibility
      + `<w:p xmlns:m0="http://schemas.openxmlformats.org/markup-compatibility/2006"><w:r>`
      + `<m0:AlternateContent><m0:Choice Requires="wps"><w:t>Custom Prefix</w:t></m0:Choice>`
      + `<m0:Fallback><w:t>Custom Prefix</w:t></m0:Fallback></m0:AlternateContent>`
      + `</w:r></w:p>`,
    )

    const { blocks } = docxRead(pkg)
    assert.deepEqual(blocks.map(b => b.text), [
      'Callout Box',
      'First Choice',
      'Fallback Only',
      'Outer Inner Choice',
      'Shape Callout',
      'Custom Prefix',
    ])
  })

  test('does not duplicate AlternateContent textboxes in tables, headers, footnotes, or comments', () => {
    const shapePara = (label) =>
      `<w:p><w:r><mc:AlternateContent>`
      + `<mc:Choice Requires="wps"><w:drawing><wps:txbx><w:txbxContent><w:p><w:r><w:t>${label}</w:t></w:r></w:p></w:txbxContent></wps:txbx></w:drawing></mc:Choice>`
      + `<mc:Fallback><w:pict><v:textbox><w:txbxContent><w:p><w:r><w:t>${label}</w:t></w:r></w:p></w:txbxContent></v:textbox></w:pict></mc:Fallback>`
      + `</mc:AlternateContent></w:r></w:p>`

    const pkg = makeDocx(
      `<w:tbl><w:tr><w:tc>${shapePara('Cell Box')}</w:tc></w:tr></w:tbl>`
      + `<w:p><w:r><w:t>Body</w:t></w:r><w:r><w:commentReference w:id="1"/></w:r></w:p>`
      + `<w:sectPr><w:headerReference w:type="default" r:id="rIdH1"/></w:sectPr>`,
      {
        headerXml: shapePara('Header Box'),
        footnoteXml: shapePara('Footnote Box'),
        commentXml: shapePara('Comment Box'),
      },
    )

    const res = docxRead(pkg)
    assert.equal(res.blocks[0].rows[0][0].text, 'Cell Box')
    assert.equal(res.sections[0].text, 'Header Box')
    assert.equal(res.notes[0].text, 'Footnote Box')
    assert.equal(res.comments[0].text, 'Comment Box')
  })

  test('ignores pretty-print indentation while preserving xml:space="preserve", CDATA, RUN_MARKS, math, DrawingML, and ruby', () => {
    const pkg = makeDocx(
      `<w:p>`
      + `<w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr>`
      + `<w:r><w:t xml:space="preserve">  Hello </w:t></w:r>`
      + `<w:r><w:tab/><w:t><![CDATA[World]]></w:t><w:br/><w:t xml:space="preserve">Line 2 </w:t><w:cr/><w:t>Line 3</w:t></w:r>`
      + `</w:p>`
      + `<w:p>`
      + `<m:oMath><m:r><m:t>E=mc^2</m:t></m:r></m:oMath>`
      + `<w:r><w:t xml:space="preserve"> </w:t></w:r>`
      + `<w:r><w:drawing><a:txBody><a:p><a:r><a:t>Diagram</a:t></a:r></a:p></a:txBody></w:drawing></w:r>`
      + `<w:r><w:t xml:space="preserve"> </w:t></w:r>`
      + `<w:ruby><w:rubyPr/><w:rt><w:r><w:t>rt</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>base</w:t></w:r></w:rubyBase></w:ruby>`
      + `</w:p>`,
    )
    // Pretty-print document.xml as `unpack` does, introducing newlines & indentation between elements.
    const pretty = prettyXml(parseXml(pkg.get('word/document.xml')))
    assert.ok(pretty.includes('\n      <w:r>'))
    pkg.put('word/document.xml', pretty)

    const { blocks } = docxRead(pkg)
    assert.equal(blocks[0].text, '  Hello \tWorld\nLine 2 \nLine 3')
    assert.equal(blocks[1].text, 'E=mc^2 Diagram rtbase')
  })

  test('CLI `office.js docx read` matches the #4989 repro expectation end-to-end', () => {
    const dir = mkdtempSync(join(tmpdir(), 'office-4989-'))
    try {
      const file = join(dir, 'repro.docx')
      const pkg = makeDocx(
        `<w:p>`
        + `<w:r><w:t xml:space="preserve">See </w:t></w:r>`
        + `<w:r><w:fldChar w:fldCharType="begin"/></w:r>`
        + `<w:r><w:instrText xml:space="preserve"> HYPERLINK "https://example.com" \\t "_blank" </w:instrText></w:r>`
        + `<w:r><w:fldChar w:fldCharType="separate"/></w:r>`
        + `<w:r><w:t>Example Site</w:t></w:r>`
        + `<w:r><w:fldChar w:fldCharType="end"/></w:r>`
        + `<w:r><w:t xml:space="preserve"> on page </w:t></w:r>`
        + `<w:r><w:fldChar w:fldCharType="begin"/></w:r>`
        + `<w:r><w:instrText xml:space="preserve"> PAGE \\* MERGEFORMAT </w:instrText></w:r>`
        + `<w:r><w:fldChar w:fldCharType="separate"/></w:r>`
        + `<w:r><w:t>3</w:t></w:r>`
        + `<w:r><w:fldChar w:fldCharType="end"/></w:r>`
        + `</w:p>`
        + `<w:p><w:r><mc:AlternateContent>`
        + `<mc:Choice Requires="wps"><w:t>Callout Box</w:t></mc:Choice>`
        + `<mc:Fallback><w:t>Callout Box</w:t></mc:Fallback>`
        + `</mc:AlternateContent></w:r></w:p>`,
      )
      writeFileSync(file, pkg.save())
      const out = JSON.parse(execFileSync(process.execPath, [CLI, 'docx', 'read', file, '--json'], { encoding: 'utf8' }))
      assert.equal(out.ok, true)
      assert.deepEqual(out.data.blocks.map(b => b.text), ['See Example Site on page 3', 'Callout Box'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
