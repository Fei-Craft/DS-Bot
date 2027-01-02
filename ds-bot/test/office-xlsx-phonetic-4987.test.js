// Regression tests for #4987: xlsx read must skip OOXML phonetic guide runs
// (<rPh>) in <si> shared strings and <is> inline strings while preserving real
// text, rich runs, xml:space="preserve" whitespace, and ignoring pretty-print
// indentation between elements.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { Package } from '../src/office/package.js'
import { xlsxRead } from '../src/office/xlsx.js'
import { writeZip } from '../src/office/zip.js'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const CLI = join(ROOT, 'office.js')

const MAIN_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const CT_NS = 'http://schemas.openxmlformats.org/package/2006/content-types'

function buildXlsxBuffer({ sharedStringsXml, sheetXml }) {
  const ctOverrides = [
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>',
  ]
  const wbRels = [
    `<Relationship Id="rId1" Type="${REL_NS}/worksheet" Target="worksheets/sheet1.xml"/>`,
  ]
  const members = [
    {
      name: '_rels/.rels',
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${PKG_REL_NS}"><Relationship Id="rId1" Type="${REL_NS}/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
    },
    {
      name: 'xl/workbook.xml',
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="${MAIN_NS}" xmlns:r="${REL_NS}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`),
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      data: Buffer.from(sheetXml),
    },
  ]
  if (sharedStringsXml !== undefined) {
    ctOverrides.push('<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>')
    wbRels.push(`<Relationship Id="rId2" Type="${REL_NS}/sharedStrings" Target="sharedStrings.xml"/>`)
    members.push({ name: 'xl/sharedStrings.xml', data: Buffer.from(sharedStringsXml) })
  }
  members.unshift({
    name: '[Content_Types].xml',
    data: Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><Types xmlns="${CT_NS}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${ctOverrides.join('')}</Types>`),
  })
  members.push({
    name: 'xl/_rels/workbook.xml.rels',
    data: Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${PKG_REL_NS}">${wbRels.join('')}</Relationships>`),
  })
  return writeZip(members)
}

function withXlsx(opts, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'office-xlsx-rph-'))
  try {
    const file = join(dir, 'book.xlsx')
    writeFileSync(file, buildXlsxBuffer(opts))
    return fn(file, dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('xlsx phonetic runs (<rPh>) regression (#4987)', () => {
  test('skips <rPh> in plain shared strings, rich-text shared strings, and inline strings', () => {
    const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="${MAIN_NS}" count="2" uniqueCount="2">
  <si><t>東京</t><rPh sb="0" eb="2"><t>トウキョウ</t></rPh><phoneticPr fontId="1" type="noConversion"/></si>
  <si><r><rPr><b/></rPr><t>山田</t></r><r><rPr><rFont val="MS PGothic"/></rPr><t>太郎</t></r><rPh sb="0" eb="2"><t>ヤマダ</t></rPh><rPh sb="2" eb="4"><t>タロウ</t></rPh><phoneticPr fontId="1" type="noConversion"/></si>
</sst>`
    const sheetXml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="${MAIN_NS}"><sheetData><row r="1">
  <c r="A1" t="s"><v>0</v></c>
  <c r="B1" t="s"><v>1</v></c>
  <c r="C1" t="inlineStr"><is><t>大阪</t><rPh sb="0" eb="2"><t>オオサカ</t></rPh><phoneticPr fontId="1" type="noConversion"/></is></c>
  <c r="D1" t="inlineStr"><is><r><t>京都</t></r><r><t>府</t></r><rPh sb="0" eb="2"><t>キョウト</t></rPh></is></c>
</row></sheetData></worksheet>`

    withXlsx({ sharedStringsXml, sheetXml }, (file) => {
      const grid = xlsxRead(Package.open(file), 'Sheet1')
      assert.deepEqual(grid.rows, [{
        row: 1,
        cells: {
          A1: { v: '東京' },
          B1: { v: '山田太郎' },
          C1: { v: '大阪' },
          D1: { v: '京都府' },
        },
      }])

      // Verify the bundled office.js CLI matches the source fix.
      const out = JSON.parse(execFileSync(process.execPath, [CLI, 'xlsx', 'read', file, '--sheet', 'Sheet1', '--json'], { encoding: 'utf8' }))
      assert.equal(out.ok, true)
      assert.equal(out.data.rows[0].cells.A1.v, '東京')
      assert.equal(out.data.rows[0].cells.B1.v, '山田太郎')
      assert.equal(out.data.rows[0].cells.C1.v, '大阪')
      assert.equal(out.data.rows[0].cells.D1.v, '京都府')
    })
  })

  test('preserves xml:space="preserve" spaces and newlines without leaking pretty-print indentation', () => {
    const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="${MAIN_NS}" count="4" uniqueCount="4">
  <si>
    <t xml:space="preserve">  東京  </t>
    <rPh sb="2" eb="4">
      <t>トウキョウ</t>
    </rPh>
    <phoneticPr fontId="1" type="noConversion"/>
  </si>
  <si>
    <t xml:space="preserve">   </t>
  </si>
  <si>
    <t xml:space="preserve">line 1&#10;line 2</t>
    <rPh sb="0" eb="6">
      <t>ライン</t>
    </rPh>
  </si>
  <si>
    <r>
      <rPr>
        <b/>
      </rPr>
      <t xml:space="preserve"> 山田 </t>
    </r>
    <r>
      <t xml:space="preserve"> 太郎 </t>
    </r>
    <rPh sb="1" eb="3">
      <t>ヤマダ</t>
    </rPh>
  </si>
</sst>`
    const sheetXml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="${MAIN_NS}">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
      <c r="C1" t="s"><v>2</v></c>
      <c r="D1" t="s"><v>3</v></c>
      <c r="E1" t="inlineStr">
        <is>
          <r>
            <rPr><i/></rPr>
            <t xml:space="preserve">  line A&#10;</t>
          </r>
          <r>
            <t xml:space="preserve">line B  </t>
          </r>
          <rPh sb="2" eb="8">
            <t>ライン</t>
          </rPh>
        </is>
      </c>
    </row>
  </sheetData>
</worksheet>`

    withXlsx({ sharedStringsXml, sheetXml }, (file, dir) => {
      const expected = {
        A1: { v: '  東京  ' },
        B1: { v: '   ' },
        C1: { v: 'line 1\nline 2' },
        D1: { v: ' 山田  太郎 ' },
        E1: { v: '  line A\nline B  ' },
      }
      const pkg = Package.open(file)
      assert.deepEqual(xlsxRead(pkg, 'Sheet1').rows[0].cells, expected)

      // Unpack pretty-prints XML; reading back from the unpacked directory must stay identical.
      const unpacked = join(dir, 'unpacked')
      pkg.unpack(unpacked)
      assert.deepEqual(xlsxRead(Package.loadDir(unpacked), 'Sheet1').rows[0].cells, expected)
    })
  })

  test('skips namespace-prefixed <x:rPh> and nested <rPh> elements', () => {
    const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8"?>
<x:sst xmlns:x="${MAIN_NS}" count="4" uniqueCount="4">
  <x:si>
    <x:t>横浜</x:t>
    <x:rPh sb="0" eb="2"><x:t>ヨコハマ</x:t></x:rPh>
    <x:phoneticPr fontId="1" type="noConversion"/>
  </x:si>
  <x:si>
    <x:r><x:t>名古</x:t><x:rPh sb="0" eb="2"><x:t>ナゴ</x:t></x:rPh></x:r>
    <x:r><x:t>屋</x:t></x:r>
    <x:rPh sb="0" eb="3"><x:rPh sb="0" eb="3"><x:t>ナゴヤ</x:t></x:rPh></x:rPh>
  </x:si>
  <x:si>
    <x:t>福岡<x:rPh sb="0" eb="2"><x:t>フクオカ</x:t></x:rPh></x:t>
  </x:si>
  <x:si>
    <x:t><![CDATA[A & B]]></x:t>
    <x:rPh sb="0" eb="5"><x:t>エーアンドビー</x:t></x:rPh>
  </x:si>
</x:sst>`
    const sheetXml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="${MAIN_NS}" xmlns:x="${MAIN_NS}">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
      <c r="C1" t="s"><v>2</v></c>
      <c r="D1" t="s"><v>3</v></c>
      <c r="E1" t="inlineStr"><is><t>札幌</t><x:rPh sb="0" eb="2"><x:t>サッポロ</x:t></x:rPh></is></c>
      <c r="F1" t="inlineStr"><x:is><x:t>仙台</x:t><x:rPh sb="0" eb="2"><x:t>センダイ</x:t></x:rPh></x:is></c>
    </row>
  </sheetData>
</worksheet>`

    withXlsx({ sharedStringsXml, sheetXml }, (file) => {
      assert.deepEqual(xlsxRead(Package.open(file), 'Sheet1').rows[0].cells, {
        A1: { v: '横浜' },
        B1: { v: '名古屋' },
        C1: { v: '福岡' },
        D1: { v: 'A & B' },
        E1: { v: '札幌' },
        F1: { v: '仙台' },
      })
    })
  })

  test('handles empty shared/inline strings and missing <is> without leaking phonetic or formula text', () => {
    const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="${MAIN_NS}" count="2" uniqueCount="2">
  <si><t/><rPh sb="0" eb="0"><t>ghost</t></rPh></si>
  <si/>
</sst>`
    const sheetXml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="${MAIN_NS}">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
      <c r="C1" t="inlineStr"><is><t/><rPh sb="0" eb="0"><t>ghost</t></rPh></is></c>
      <c r="D1" t="inlineStr"><is/></c>
      <c r="E1" t="inlineStr"/>
      <c r="F1" t="inlineStr"><f>A1</f></c>
    </row>
  </sheetData>
</worksheet>`

    withXlsx({ sharedStringsXml, sheetXml }, (file) => {
      assert.deepEqual(xlsxRead(Package.open(file), 'Sheet1').rows[0].cells, {
        A1: { v: '' },
        B1: { v: '' },
        C1: { v: '' },
        D1: { v: '' },
        E1: { v: '' },
        F1: { v: '', f: 'A1' },
      })
    })
  })
})
