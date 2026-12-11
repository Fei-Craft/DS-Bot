// The Live Preview Side App: a sandboxed localhost/127.0.0.1 preview right beside the
// chat, proxied through the host's two-layer `/api/bot-live-preview/<ticketId>/` route.
// Never loosens Canvas (`/api/bot-canvas`); keeps `allow-same-origin` off so previewed
// local apps can run scripts and forms without touching DS Bot's origin or cookies.
import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import { call } from './api.js'
import { RefreshIcon } from './icons.js'
import { LivePreviewIcon } from './side-app-icons.js'
import { t } from './i18n.js'

// Scripts and forms run so interactive local dev apps work; same-origin, popups,
// downloads, and top-level navigation stay strictly off.
export const LIVE_PREVIEW_SANDBOX = 'allow-scripts allow-forms'
export const LIVE_PREVIEW_NEW_URL = 'live-preview://new'
export const LIVE_APPEARANCES = [['system', 'Auto'], ['light', 'Light mode'], ['dark', 'Dark mode']]
export const LIVE_VIEWPORTS = [['fit', 'Fit', null], ['desktop', 'Desktop', 1280], ['tablet', 'Tablet', 768], ['phone', 'Phone', 390]]
export const LIVE_ZOOMS = [100, 150, 200]

const appearanceLabel = (id) => {
  if (id === 'light') return t('Light mode')
  if (id === 'dark') return t('Dark mode')
  return t('Auto')
}

const viewportLabel = (id) => {
  if (id === 'desktop') return t('Desktop')
  if (id === 'tablet') return t('Tablet')
  if (id === 'phone') return t('Phone')
  return t('Fit')
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

const ExternalIcon = () => h('svg', {
  width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
},
  h('path', { d: 'M11 4h5v5' }),
  h('path', { d: 'M16 4l-7 7' }),
  h('path', { d: 'M15 11.5V15a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 4 15V6.5A1.5 1.5 0 0 1 5.5 5H9' }),
)

/**
 * Normalizes loopback host URLs (e.g. 127.0.0.1 vs localhost) onto a same-origin path
 * under http(s) pages so strict `frame-src 'self'` CSP never blocks the preview.
 */
export const liveFrameSrc = (frameUrl, revision, pageLocation = typeof window === 'undefined' ? undefined : window.location) => {
  if (!frameUrl) return ''
  let target = frameUrl
  if (pageLocation && (pageLocation.protocol === 'http:' || pageLocation.protocol === 'https:') && /^https?:\/\//i.test(frameUrl)) {
    try {
      const parsed = new URL(frameUrl)
      if (parsed.origin !== pageLocation.origin && LOOPBACK_HOSTS.has(parsed.hostname) && parsed.pathname.startsWith('/api/bot-live-preview/')) {
        target = `${parsed.pathname}${parsed.search}`
      }
    } catch { /* keep raw frameUrl */ }
  }
  return `${target}${target.includes('?') ? '&' : '?'}r=${encodeURIComponent(revision ?? '')}`
}

const isPlaceholderUrl = value => !value || value === LIVE_PREVIEW_NEW_URL

function normalizeInputUrl(raw) {
  const trimmed = String(raw ?? '').trim()
  if (trimmed === '') return ''
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  return `http://${trimmed}`
}

function sendFrameCommand(frameEl, payload) {
  try {
    const outer = frameEl?.contentWindow
    if (!outer) return false
    const inner = outer.length > 0 ? outer[0] : outer
    if (!inner || typeof inner.postMessage !== 'function') return false
    inner.postMessage(payload, '*')
    return true
  } catch {
    return false
  }
}

export function LivePreviewView({ tab, visible, actions, subject }) {
  const ownerSessionId = (typeof tab.sessionId === 'string' && tab.sessionId.trim() !== '')
    ? tab.sessionId.trim()
    : (typeof subject === 'string' && subject.trim() !== '' ? subject.trim() : undefined)
  const initialUrl = isPlaceholderUrl(tab.displayPath) ? '' : tab.displayPath
  const [urlInput, setUrlInput] = useState(initialUrl)
  const [appearance, setAppearance] = useState(tab.appearance ?? 'system')
  const [viewport, setViewport] = useState(tab.viewport ?? 'fit')
  const [zoom, setZoom] = useState(LIVE_ZOOMS.includes(Number(tab.zoom)) ? Number(tab.zoom) : 100)
  const [status, setStatus] = useState(initialUrl ? 'loading' : 'empty')
  const [preview, setPreview] = useState(null)
  const [error, setError] = useState(null)
  const [frameRev, setFrameRev] = useState(0)
  const frameRef = useRef(null)
  const requestSeq = useRef(0)
  const activeTicketRef = useRef(null)
  const loadedKeyRef = useRef(null)

  const openUrl = useCallback(async (rawUrl, opts = {}) => {
    const normalized = normalizeInputUrl(rawUrl)
    if (!normalized) {
      setStatus('empty')
      setPreview(null)
      setError(null)
      return
    }
    const seq = ++requestSeq.current
    setUrlInput(normalized)
    setStatus('loading')
    setError(null)
    const nextAppearance = opts.appearance ?? appearance
    const nextViewport = opts.viewport ?? viewport
    const nextZoom = opts.zoom ?? zoom
    try {
      const opened = await call('live-preview-open', {
        url: normalized,
        title: opts.title ?? tab.title,
        appearance: nextAppearance,
        viewport: nextViewport,
        zoom: nextZoom,
        sessionId: ownerSessionId,
      })
      if (seq !== requestSeq.current) return
      if (activeTicketRef.current && activeTicketRef.current !== opened?.ticketId) {
        void call('live-preview-close', { ticketId: activeTicketRef.current }).catch(() => {})
      }
      activeTicketRef.current = opened?.ticketId ?? null
      setPreview(opened)
      setUrlInput(opened.url ?? normalized)
      setAppearance(opened.appearance ?? nextAppearance)
      setViewport(opened.viewport ?? nextViewport)
      setZoom(LIVE_ZOOMS.includes(Number(opened.zoom)) ? Number(opened.zoom) : nextZoom)
      setStatus('ready')
      setFrameRev(n => n + 1)
    } catch (err) {
      if (seq !== requestSeq.current) return
      setPreview(null)
      setStatus('error')
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [appearance, viewport, zoom, tab.title, ownerSessionId])

  // Close the active ticket when the Live Preview view unmounts (including manual URLs).
  useEffect(() => () => {
    const tid = activeTicketRef.current
    activeTicketRef.current = null
    if (tid) void call('live-preview-close', { ticketId: tid }).catch(() => {})
  }, [])

  // Open automatically when the tab points to a real URL, without reloading on visibility toggles.
  useEffect(() => {
    if (!visible) return
    const nextUrl = isPlaceholderUrl(tab.displayPath) ? '' : tab.displayPath
    const loadSignature = `${tab.key}|${nextUrl}|${tab.appearance ?? 'system'}|${tab.viewport ?? 'fit'}|${tab.zoom ?? 100}`
    if (loadedKeyRef.current === loadSignature) return
    loadedKeyRef.current = loadSignature
    if (!nextUrl) {
      setStatus('empty')
      setPreview(null)
      setError(null)
      return
    }
    void openUrl(nextUrl, {
      title: tab.title,
      appearance: tab.appearance ?? 'system',
      viewport: tab.viewport ?? 'fit',
      zoom: LIVE_ZOOMS.includes(Number(tab.zoom)) ? Number(tab.zoom) : 100,
    })
  }, [tab.key, tab.displayPath, tab.appearance, tab.viewport, tab.zoom, visible])

  const onSubmit = (event) => {
    event.preventDefault()
    const normalized = normalizeInputUrl(urlInput)
    if (!normalized) return
    void openUrl(normalized)
  }

  const refresh = () => {
    if (preview?.url || !isPlaceholderUrl(tab.displayPath)) {
      void openUrl(preview?.url || tab.displayPath)
    } else if (urlInput.trim()) {
      void openUrl(urlInput)
    }
  }

  const pickAppearance = (next) => {
    setAppearance(next)
    const sent = sendFrameCommand(frameRef.current, { type: 'dsb-preview:cmd', action: 'set-appearance', appearance: next })
    if (preview?.ticketId) {
      void call('live-preview-update', { ticketId: preview.ticketId, appearance: next }).then((updated) => {
        setPreview(prev => (prev ? { ...prev, ...updated } : updated))
        if (!sent) setFrameRev(n => n + 1)
      }).catch((err) => {
        actions?.reportError?.(err, 'live-preview-update')
      })
    }
  }

  const pickViewport = (next) => {
    setViewport(next)
    if (preview?.ticketId) {
      void call('live-preview-update', { ticketId: preview.ticketId, viewport: next }).then(updated => setPreview(prev => (prev ? { ...prev, ...updated } : updated))).catch(() => {})
    }
  }

  const pickZoom = (next) => {
    setZoom(next)
    if (preview?.ticketId) {
      void call('live-preview-update', { ticketId: preview.ticketId, zoom: next }).then(updated => setPreview(prev => (prev ? { ...prev, ...updated } : updated))).catch(() => {})
    }
  }

  const openExternal = () => {
    const target = preview?.url || (!isPlaceholderUrl(tab.displayPath) ? tab.displayPath : '')
    if (!target || typeof window === 'undefined') return
    try {
      const parsed = new URL(target)
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && LOOPBACK_HOSTS.has(parsed.hostname)) {
        window.open(parsed.href, '_blank', 'noopener,noreferrer')
      }
    } catch { /* ignore non-URL */ }
  }

  const targetWidth = LIVE_VIEWPORTS.find(([id]) => id === viewport)?.[2] ?? null
  const scale = zoom / 100
  const src = preview?.frameUrl ? liveFrameSrc(preview.frameUrl, String(frameRev)) : ''
  const activeUrl = preview?.url || (!isPlaceholderUrl(tab.displayPath) ? tab.displayPath : '')
  const frameTitle = activeUrl ? t('Live preview of {url}', { url: activeUrl }) : t('Live Preview')

  let body
  if (status === 'empty') {
    body = h('div', { className: 'bt-sapp-empty' },
      h('span', { className: 'bt-sapp-live-ico', 'aria-hidden': true }, h(LivePreviewIcon)),
      h('div', { className: 'bt-sapp-empty-title' }, t('Live Preview')),
      h('div', { className: 'bt-sapp-empty-note' }, t('Preview a localhost or 127.0.0.1 web app right beside your chat.')),
      h('form', { className: 'bt-sapp-empty-form', onSubmit },
        h('input', {
          type: 'url',
          inputMode: 'url',
          className: 'bt-sapp-empty-input',
          value: urlInput,
          placeholder: 'http://127.0.0.1:3000',
          'aria-label': t('Localhost URL'),
          onChange: event => setUrlInput(event.target.value),
        }),
        h('button', { type: 'submit', className: 'bt-soft bt-sapp-primary', disabled: urlInput.trim() === '' }, t('Open preview'))))
  } else if (status === 'error') {
    body = h('div', { className: 'bt-sapp-empty' },
      h('div', { className: 'bt-sapp-empty-title' }, t("Couldn't open live preview")),
      activeUrl ? h('div', { className: 'bt-sapp-empty-path' }, activeUrl) : null,
      h('div', { className: 'bt-sapp-empty-note' }, error || t('Check that the local server is running on localhost or 127.0.0.1.')),
      h('button', { type: 'button', className: 'bt-soft', onClick: refresh }, t('Try again')))
  } else if (src) {
    const stageStyle = targetWidth
      ? { width: `${Math.round(targetWidth * scale)}px`, minHeight: `${Math.round(640 * scale)}px` }
      : { width: `${zoom}%`, minHeight: `${zoom}%` }
    const frameStyle = {
      width: targetWidth ? `${targetWidth}px` : `${100 / scale}%`,
      height: targetWidth ? '100%' : `${100 / scale}%`,
      ...(scale !== 1 ? { transform: `scale(${scale})`, transformOrigin: '0 0' } : {}),
    }
    body = h('div', {
      className: 'bt-sapp-stage bt-sapp-live-stage',
      'data-fit': targetWidth ? undefined : '',
      'data-zoom': zoom !== 100 ? String(zoom) : undefined,
      'data-appearance': appearance,
    },
      h('div', { className: 'bt-sapp-zoom-box', style: scale !== 1 || targetWidth ? stageStyle : undefined },
        h('iframe', {
          ref: frameRef,
          key: src,
          src,
          title: frameTitle,
          sandbox: LIVE_PREVIEW_SANDBOX,
          referrerPolicy: 'no-referrer',
          loading: 'eager',
          className: 'bt-sapp-frame bt-sapp-live-frame',
          style: scale !== 1 || targetWidth ? frameStyle : undefined,
        })))
  } else {
    body = h('div', { className: 'bt-sapp-empty' },
      h('div', { className: 'bt-sapp-empty-title' }, t('Connecting to local preview…')),
      activeUrl ? h('div', { className: 'bt-sapp-empty-path' }, activeUrl) : null)
  }

  return h('div', { className: 'bt-panel-view bt-sapp', 'data-app': 'live-preview', 'data-status': status },
    h('div', { className: 'bt-sapp-bar bt-sapp-live-bar' },
      h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Refresh'), title: t('Refresh'), onClick: refresh, disabled: status === 'empty' && urlInput.trim() === '' }, h(RefreshIcon)),
      h('form', { className: 'bt-sapp-url', onSubmit },
        h('input', {
          type: 'text',
          inputMode: 'url',
          className: 'bt-sapp-url-in',
          value: urlInput,
          placeholder: 'http://127.0.0.1:3000',
          'aria-label': t('Localhost URL'),
          onChange: event => setUrlInput(event.target.value),
        }),
        h('button', { type: 'submit', className: 'bt-sapp-url-go', disabled: urlInput.trim() === '' }, t('Go'))),
      h('button', {
        type: 'button',
        className: 'bt-icon-btn',
        'aria-label': t('Open in browser'),
        title: t('Open in browser'),
        disabled: !activeUrl,
        onClick: openExternal,
      }, h(ExternalIcon))),
    h('div', { className: 'bt-sapp-bar bt-sapp-live-controls' },
      h('span', { className: 'bt-sapp-group', role: 'group', 'aria-label': t('Appearance') },
        LIVE_APPEARANCES.map(([id]) => h('button', {
          key: id, type: 'button', className: 'bt-sapp-device', 'aria-pressed': appearance === id, onClick: () => pickAppearance(id),
        }, appearanceLabel(id)))),
      h('span', { className: 'bt-sapp-sep', 'aria-hidden': true }),
      h('span', { className: 'bt-sapp-group', role: 'group', 'aria-label': t('Viewport') },
        LIVE_VIEWPORTS.map(([id]) => h('button', {
          key: id, type: 'button', className: 'bt-sapp-device', 'aria-pressed': viewport === id, onClick: () => pickViewport(id),
        }, viewportLabel(id)))),
      h('span', { className: 'bt-sapp-group bt-sapp-zoom-group', role: 'group', 'aria-label': t('Zoom') },
        LIVE_ZOOMS.map(pct => h('button', {
          key: pct, type: 'button', className: 'bt-sapp-device', 'aria-pressed': zoom === pct, onClick: () => pickZoom(pct),
        }, `${pct}%`)))),
    h('div', { className: 'bt-sapp-status', 'data-status': status },
      h('span', { className: 'bt-sapp-status-path', title: activeUrl || t('Localhost only') }, activeUrl || t('Localhost only')),
      h('span', { className: 'bt-sapp-status-note' }, status === 'loading' ? t('Loading…') : status === 'error' ? t('Failed') : status === 'ready' ? `${zoom}%` : t('Ready')),
      status === 'error' ? h('button', { type: 'button', className: 'bt-sapp-retry', onClick: refresh }, t('Try again')) : null),
    h('div', { className: 'bt-sapp-body' }, body))
}
