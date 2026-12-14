import assert from 'node:assert/strict'
import test from 'node:test'
import { pdfPreviewSelection, previewQuoteFile } from '../ui/src/preview-quote.js'

test('preview quotes travel as a plain-text attachment with source and location', async () => {
  const { file, text } = previewQuoteFile({
    text: '  selected line\nsecond line  ',
    source: 'reports/Quarterly results.docx',
    location: 'Pages 2–3',
  })
  assert.equal(file.type, 'text/plain')
  assert.match(file.name, /\.txt$/)
  assert.equal(text, 'Source: reports/Quarterly results.docx (Pages 2–3)\n\nselected line\nsecond line')
  assert.equal(await file.text(), text)
})

test('empty selections are not attached', () => {
  assert.equal(previewQuoteFile({ text: ' \n', source: 'report.pdf' }), null)
})

test('PDF selections resolve the page range and reject a range crossing out of the preview', () => {
  const node = pageNumber => ({ parentElement: { closest: () => ({ dataset: { pageNumber } }) } })
  const first = node('2')
  const last = node('3')
  const stage = { contains: item => item === first || item === last }
  const select = endContainer => ({
    rangeCount: 1,
    toString: () => 'excerpt',
    getRangeAt: () => ({ startContainer: first, endContainer }),
  })
  assert.deepEqual(pdfPreviewSelection(stage, select(last), 'blob:pdf'), {
    text: 'excerpt', first: 2, last: 3, url: 'blob:pdf',
  })
  assert.equal(pdfPreviewSelection(stage, select(node('4')), 'blob:pdf'), null)
})
