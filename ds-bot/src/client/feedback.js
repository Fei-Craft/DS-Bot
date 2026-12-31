// Settings → Feedback: report a problem as a GitHub issue with the diagnostics filled
// in, see the latest errors, and download the log. Also the toast for actions that
// fail away from any form (menus, the palette).
import { createElement as h, useEffect, useRef, useState } from 'react'
import { DelayedLoading } from './delayed-loading.js'
import { clearClientErrors, clientErrors, clientFacts, extractProviderReason, failureLabel, isAuthLikeFailure, issueUrl, shouldShowProviderReason, WHAT_MAX } from './diagnostics.js'
import { dateLocale, hostText, t } from './i18n.js'
import { SPRING_SHAPE } from './motion.js'
import { reserveWindow } from './open-window.js'
import { InfoLabel } from './info-label.js'

export { ErrorToast } from './error-toast.js'

export const FeedbackIcon = () => h('svg', { width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
  h('path', { d: 'M4 4.5h12a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H9l-3.5 3v-3H4a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1z' }), h('path', { d: 'M10 7v2.6M10 11.4h.01' }))

function download(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = name
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

// No clipboard API (an insecure context, a locked-down WebView) is a failure,
// not a success: the caller then opens the preview to copy by hand.
const copy = text => (navigator.clipboard === undefined
  ? Promise.resolve(false)
  : navigator.clipboard.writeText(text).then(() => true, () => false))

export function whenText(time) {
  const date = new Date(time)
  const today = new Date().toDateString() === date.toDateString()
  const clock = date.toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit' })
  return today ? clock : `${date.toLocaleDateString(dateLocale(), { month: 'short', day: 'numeric' })} ${clock}`
}

function entrySummary(entry) {
  if (entry.source === 'turn') {
    const label = failureLabel(entry.code, entry.text, entry.status)
    if (shouldShowProviderReason(entry.code, entry.status, entry.text)) {
      const detail = extractProviderReason(entry.text, entry.code, entry.status)
      if (detail !== '' && detail !== label) return `${label}: ${detail}`
    }
    return label
  }
  return entry.text
}

const SOURCES = { turn: 'Model call', host: 'DS Bot', api: 'DS Bot', browser: 'This window' }

// Where the new issue opens; `go(url)` tells whether it did.
const issueWindow = reserveWindow

function FeedbackErrorsSkeleton() {
  return h('div', { className: 'bt-set-row bt-fb-skel-row', role: 'status', 'aria-busy': true, 'aria-label': t('Loading…') },
    h('span', { className: 'bt-fb-skel-dot' }),
    h('div', { className: 'bt-set-copy bt-fb-skel-copy' },
      h('span', { className: 'bt-fb-skel-line bt-fb-skel-title' }),
      h('span', { className: 'bt-fb-skel-line bt-fb-skel-sub' })))
}

function failureMessage(failure) {
  const raw = typeof failure?.message === 'string' ? failure.message.trim() : String(failure ?? '').trim()
  return (raw ? hostText(raw).trim() : '') || t('Request failed')
}

export function FeedbackPage({ actions, run, Section, Row }) {
  const [what, setWhat] = useState('')
  const [report, setReport] = useState(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [preview, setPreview] = useState(false)
  const [note, setNote] = useState('')
  const aliveRef = useRef(true)
  const latestRef = useRef(0)
  const hasReportRef = useRef(false)
  useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])
  // Each action reads the report again, so it holds errors from the last few seconds.
  const fetchReport = (ticket = ++latestRef.current) => {
    if (!hasReportRef.current) {
      setLoading(true)
      setLoadError('')
    }
    let req
    try {
      if (typeof actions?.diagnostics !== 'function') throw new Error('Request failed')
      req = Promise.resolve(actions.diagnostics({ client: clientFacts(), clientErrors: clientErrors() }))
    } catch (failure) {
      req = Promise.reject(failure)
    }
    return req.then((next) => {
      if (!next || typeof next !== 'object') throw new Error('Request failed')
      return next
    }).then((next) => {
      if (!aliveRef.current || ticket !== latestRef.current) return null
      hasReportRef.current = true
      setReport(next)
      setLoadError('')
      setLoading(false)
      return next
    }, (failure) => {
      if (!aliveRef.current || ticket !== latestRef.current) return null
      setLoading(false)
      if (!hasReportRef.current) {
        setLoadError(failureMessage(failure))
        return null
      }
      throw failure
    })
  }
  const load = () => fetchReport().then(() => undefined)
  const loadInitial = (clearOuter = false) => {
    const ticket = ++latestRef.current
    setLoading(true)
    setLoadError('')
    return fetchReport(ticket)
      .then((next) => {
        if (clearOuter && next && aliveRef.current && ticket === latestRef.current) {
          void run(Promise.resolve())
        }
      })
      .catch(() => undefined)
  }
  useEffect(() => { void loadInitial() }, [])

  const copyReport = () => {
    const ticket = ++latestRef.current
    return run(fetchReport(ticket).then(async (next) => {
      if (!next || !aliveRef.current || ticket !== latestRef.current) return
      const copied = await copy(next.markdown)
      if (!aliveRef.current || ticket !== latestRef.current) return
      setNote(copied ? t('Copied the diagnostics.') : t('Could not copy. Select the text below and copy it.'))
      if (!copied) setPreview(true)
    }))
  }
  const [issueLink, setIssueLink] = useState(null)
  const openIssue = () => {
    const target = issueWindow()
    const ticket = ++latestRef.current
    let navigated = false
    run(fetchReport(ticket).then(async (next) => {
      if (!next || !aliveRef.current || ticket !== latestRef.current) {
        target.close()
        return
      }
      const copied = await copy(next.markdown)
      if (!aliveRef.current || ticket !== latestRef.current) {
        target.close()
        return
      }
      const { url, inline } = issueUrl(next.issuesUrl, { what, diagnostics: next.markdown })
      if (target.go(url)) {
        navigated = true
        setIssueLink(null)
        setNote(inline
          ? t('Opened a new GitHub issue with the diagnostics filled in. Check it before you submit.')
          : copied
            ? t('Opened a new GitHub issue. The diagnostics are long, so they are on the clipboard: paste them into the issue.')
            : t('Opened a new GitHub issue. Copy the diagnostics below into it.'))
      } else {
        setIssueLink(url)
        setNote(t('The browser blocked the new window.'))
      }
      if (!inline && !copied) setPreview(true)
    }).catch((failure) => {
      if (!navigated) target.close()
      throw failure
    }))
  }
  const downloadLog = () => run(actions.diagnosticsLog().then((text) => {
    download('ds-bot-diagnostics.log', text || 'No entries.\n')
    setNote(t('Downloaded the log. Keys, tokens, and your home folder are hidden in it.'))
  }))
  const clearLog = () => run(actions.diagnosticsClear().then(clearClientErrors).then(load).then(() => setNote(t('Cleared the error log.'))))

  // The report needs the Bot API; this window's own errors show without it.
  const browserErrors = clientErrors().map(entry => ({ ...entry, source: 'browser' }))
  const entries = [...(report?.entries ?? []), ...browserErrors].sort((a, b) => new Date(b.time) - new Date(a.time))
  const total = (report?.total ?? 0) + browserErrors.length
  const shown = entries.slice(0, 8)
  return [
    h(Section, { key: 'report', title: t('Report a problem'), tour: 'feedback-report' },
      h('div', { className: 'bt-set-row bt-set-paste bt-fb-what' },
        h('textarea', { id: 'bt-fb-what', className: 'bt-input bt-input-area', value: what, maxLength: WHAT_MAX, 'aria-label': t('What happened?'), placeholder: t('What happened?'), onChange: event => setWhat(event.target.value) })),
      h(Row, { label: h(InfoLabel, { label: t('Diagnostics'), info: t('Versions, system, models, and the latest errors. Saved keys, tokens, and your home folder are hidden.') }), settingId: 'feedback-diagnostics' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setPreview(!preview), 'aria-expanded': preview }, preview ? t('Hide') : t('Show')),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: copyReport }, t('Copy')),
        h('button', { type: 'button', className: 'bt-fb-primary', title: t('Nothing is sent until you submit it on GitHub.'), onClick: openIssue }, t('Report on GitHub'))),
      preview ? h('div', { className: 'bt-set-row bt-fb-preview' }, h('pre', { tabIndex: 0, 'aria-label': t('Diagnostics') }, report?.markdown || (loadError || t('Loading…')))) : null),
    note ? h('div', { key: 'note', className: 'bt-note bt-fb-note', role: 'status' },
      note,
      issueLink ? [' ', h('a', { key: 'link', href: issueLink, target: '_blank', rel: 'noopener noreferrer' }, t('Open the issue'))] : null) : null,
    h(Section, {
      key: 'errors',
      title: report ? t('Recent errors · {count}', { count: total }) : t('Recent errors'),
      tour: 'feedback-errors',
      settingId: 'feedback-error-log',
      action: h('div', { className: 'bt-fb-actions' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: downloadLog }, t('Download')),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: clearLog, disabled: !report || total === 0 }, t('Clear'))),
    },
      report === null && loadError
        ? h('div', { key: 'load-error', className: 'bt-set-row bt-fb-err-row', role: 'alert' },
            h('span', { className: 'bt-danger bt-set-hint' }, loadError),
            h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: loading, onClick: () => void loadInitial(true) }, t('Retry')))
        : report === null
          ? h(DelayedLoading, { key: 'loading' }, h(FeedbackErrorsSkeleton))
          : null,
      shown.map((entry, index) => h('div', { key: `${entry.time}-${index}`, className: 'bt-set-row bt-fb-entry', title: isAuthLikeFailure(entry.code, entry.status) ? (entry.code || undefined) : entry.text },
            h('span', { className: 'bt-fb-dot', 'data-level': entry.level, 'aria-hidden': true }),
            h('div', { className: 'bt-set-copy' },
              h('span', { className: 'bt-fb-text' }, entrySummary(entry)),
              h('span', { className: 'bt-set-hint' }, [whenText(entry.time), entry.bot, entry.where, t(SOURCES[entry.source] ?? 'DS Bot')].filter(Boolean).join(' · '))),
            entry.code ? h('span', { className: 'bt-tag bt-fb-code' }, entry.status ? `${entry.code} ${entry.status}` : entry.code) : null))),
  ]
}

export const FEEDBACK_CSS = `
.bt-fb-actions{display:inline-flex;align-items:center;gap:6px}
.bt-fb-what{cursor:default}
.bt-fb-what:hover,.bt-fb-entry:hover,.bt-fb-preview:hover,.bt-fb-err-row:hover,.bt-fb-skel-row:hover{background:none}
.bt-fb-err-row{cursor:default;justify-content:space-between;gap:12px}
.bt-fb-skel-row{cursor:default;align-items:flex-start}
.bt-fb-skel-dot{flex:none;width:6px;height:6px;border-radius:50%;corner-shape:round;margin-top:6px;background:var(--bt-hover)}
.bt-fb-skel-copy{gap:6px}
.bt-fb-skel-line{display:block;height:10px;border-radius:4px;background:var(--bt-hover)}
.bt-fb-skel-title{width:52%}
.bt-fb-skel-sub{width:34%}
.bt-fb-what .bt-input-area{min-height:80px}
.bt-fb-preview{cursor:default;padding:0}
.bt-fb-preview pre{margin:0;width:100%;max-height:240px;overflow:auto;padding:10px 12px;box-sizing:border-box;font:11px/16px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--bt-ink-2);white-space:pre-wrap;word-break:break-word;outline:none}
.bt-fb-primary{height:28px;border-radius:999px;border:0;background:var(--bt-accent);color:var(--bt-accent-ink);padding:0 14px;font-size:12px;cursor:pointer;transition:filter .12s ease;flex:none;white-space:nowrap}
.bt-fb-primary:hover{filter:brightness(1.08)}
.bt-fb-primary:active{filter:brightness(.94)}
.bt-fb-primary:disabled{opacity:.6;cursor:default;filter:none}
.bt-fb-note{margin:-8px 4px 0}
.bt-fb-entry{cursor:default;align-items:flex-start}
.bt-fb-dot{flex:none;width:6px;height:6px;border-radius:50%;corner-shape:round;margin-top:6px;background:var(--bt-danger)}
.bt-fb-dot[data-level=warn]{background:var(--bt-warn)}
.bt-fb-text{overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;word-break:break-word}
.bt-fb-code{flex:none;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px}
.bt-event-error{color:var(--bt-danger)}
.bt-toast{position:fixed;left:50%;bottom:74px;z-index:var(--bt-z-toast);box-sizing:border-box;display:flex;align-items:center;gap:8px;max-width:min(560px,calc(100vw - 32px));padding:8px 8px 8px 14px;border-radius:12px;background:var(--bt-card);color:var(--bt-ink);border:1px solid var(--bt-line-2);box-shadow:0 8px 28px rgba(0,0,0,.14);font-size:13px;line-height:18px;transform:translateX(-50%);animation:bt-toast-in ${SPRING_SHAPE.duration}ms ${SPRING_SHAPE.easing},bt-veil-in .2s ease-out}
.bt-toast{bottom:calc(74px + env(safe-area-inset-bottom,0px))}
.bt-toast[data-leaving]{opacity:0;transform:translate(-50%,6px) scale(.98);filter:blur(3px);transition:opacity .18s ease-in,transform .18s ease-in,filter .18s ease-in}
.bt-toast-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical}
.bt-toast-text::before{content:'';display:inline-block;width:6px;height:6px;border-radius:50%;corner-shape:round;background:var(--bt-danger);margin:0 8px 1px 0}
.bt-toast[data-tone=success] .bt-toast-text::before{background:var(--bt-green)}
.bt-toast[data-tone=info] .bt-toast-text::before{background:var(--bt-accent)}
.bt-toast[data-tone=warn] .bt-toast-text::before{background:var(--bt-warn)}
.bt-toast-link{flex:none;border:0;background:none;color:var(--bt-ink-2);font:inherit;font-size:12px;cursor:pointer;padding:4px 6px;border-radius:6px}
.bt-toast-link:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-toast-close{flex:none}
@keyframes bt-toast-in{from{transform:translate(-50%,16px) scale(.94)}}
@media (prefers-reduced-motion:reduce){.bt-toast{animation:none}.bt-toast[data-leaving]{transition:none}}
`
