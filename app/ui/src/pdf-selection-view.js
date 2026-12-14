import { createElement as h, useEffect, useRef } from 'react'
import { AnnotationMode, getDocument, GlobalWorkerOptions, PermissionFlag } from 'pdfjs-dist'
import { pdfPreviewSelection } from './preview-quote.js'

const viewerStyles = import.meta.glob('../../node_modules/pdfjs-dist/web/pdf_viewer.css')

const resources = import.meta.glob([
  '../../node_modules/pdfjs-dist/build/pdf.worker.min.mjs',
  '../../node_modules/pdfjs-dist/cmaps/*.bcmap',
  '../../node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}',
  '../../node_modules/pdfjs-dist/wasm/{jbig2,openjpeg}.wasm',
], { eager: true, query: '?url&no-inline', import: 'default' })
GlobalWorkerOptions.workerSrc = resources['../../node_modules/pdfjs-dist/build/pdf.worker.min.mjs']
const resourceDirs = { cMapUrl: 'cmaps', standardFontDataUrl: 'standard_fonts', wasmUrl: 'wasm' }

class PdfResources {
  async fetch({ kind, filename }) {
    const url = resources[`../../node_modules/pdfjs-dist/${resourceDirs[kind]}/${filename}`]
    if (!url) throw new Error('Unknown PDF resource')
    const response = await fetch(url)
    if (!response.ok) throw new Error('Could not load PDF resource')
    return new Uint8Array(await response.arrayBuffer())
  }
}

export default function PdfSelectionView({ url, zoom, setSelection, setFailedUrl }) {
  const container = useRef(null)
  const viewer = useRef(null)
  const zoomRef = useRef(zoom)
  zoomRef.current = zoom

  useEffect(() => {
    const stage = container.current
    const abort = new AbortController()
    const { signal } = abort
    let loading
    const updateSelection = () => setSelection(pdfPreviewSelection(stage, stage.ownerDocument.getSelection(), url))
    void (async () => {
      const [{ EventBus, PDFViewer }] = await Promise.all([
        import('pdfjs-dist/web/pdf_viewer.mjs'),
        viewerStyles['../../node_modules/pdfjs-dist/web/pdf_viewer.css'](),
      ])
      if (signal.aborted) return
      const eventBus = new EventBus()
      viewer.current = new PDFViewer({
        container: stage, eventBus, abortSignal: signal, enablePermissions: true,
        annotationMode: AnnotationMode.DISABLE,
      })
      eventBus.on('pagesinit', () => {
        viewer.current.currentScaleValue = zoomRef.current === null ? 'page-width' : String(zoomRef.current / 100)
      }, { signal })
      loading = getDocument({ url, BinaryDataFactory: PdfResources })
      const document = await loading.promise
      if (signal.aborted) return
      viewer.current.setDocument(document)
      const permissions = await document.getPermissions()
      if (!signal.aborted && (!permissions || permissions.has(PermissionFlag.COPY))) {
        stage.ownerDocument.addEventListener('selectionchange', updateSelection, { signal })
      }
      if (!signal.aborted) await viewer.current.pagesPromise
    })().catch(() => {
      if (!signal.aborted) setFailedUrl(url)
    })
    return () => {
      viewer.current?.setDocument(null)
      viewer.current = null
      abort.abort()
      void loading?.destroy().catch(() => {})
    }
  }, [url, setSelection, setFailedUrl])

  useEffect(() => {
    if (viewer.current?.pdfDocument) viewer.current.currentScaleValue = zoom === null ? 'page-width' : String(zoom / 100)
  }, [zoom])

  return h('div', { className: 'dsb-pv-selectable-pdf' }, h('div', { ref: container }, h('div', { className: 'pdfViewer' })))
}
