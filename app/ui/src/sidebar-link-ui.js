import { noteClientError } from '../../../ds-bot/src/client/diagnostics.js'
import { createChunkLoader } from './retryable-lazy.js'

const load = createChunkLoader(() => import('./sidebar-links.js'), 'sidebar-links')
let pending, links
let attempt = 0
const listeners = new Set()
const failed = error => noteClientError('sidebar-links', error)

function loadSidebarLinks() {
  pending ??= load(attempt++).catch(error => {
    failed(error)
    return load(attempt++)
  }).then(mod => {
    links = mod
    for (const listener of listeners) listener(mod)
    listeners.clear()
    return mod
  }).catch(error => {
    failed(error)
    pending = undefined
    return null
  })
  return pending
}

export function whenSidebarLinksReady(listener) {
  if (links) listener(links)
  else listeners.add(listener)
  loadSidebarLinks()
  return () => listeners.delete(listener)
}

export function sidebarLinkHandlers() {
  loadSidebarLinks()
  return links
}

function pendingMarkdownHref(event) {
  if (!event || event.defaultPrevented || event.button > 0) return null
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return null
  const node = event.target?.nodeType === 1 ? event.target : event.target?.parentElement
  const anchor = node?.closest?.('a')
  const href = anchor?.closest?.('.md_markdown') ? (anchor.getAttribute?.('href') ?? anchor.href) : null
  if (typeof href !== 'string') return null
  const trimmed = href.trim()
  return /^https?:\/\//iu.test(trimmed) ? trimmed : null
}

function cloneClickEvent(event) {
  return {
    button: 0,
    defaultPrevented: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    target: event.target,
    preventDefault() { this.defaultPrevented = true },
  }
}

function blockedByUi(ui) {
  if (!ui) return false
  return Boolean(
    ui.settings || ui.newChat || ui.inbox === true || ui.chatCovered === true || ui.overlayModal === true
    || ui.palette || ui.groupSearch || ui.exchange || ui.groupActivity || ui.voice
    || ui.memory || ui.shortcuts === true || ui.releaseNotes || ui.signIn
    || ui.pendingOpen || ui.leftDrawer === true,
  )
}

function isSafeExternalFallback(href) {
  try {
    const parsed = new URL(href)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    if (parsed.username !== '' || parsed.password !== '') return false
    const origin = globalThis.location?.origin
    if (origin) {
      const app = new URL(origin)
      if (parsed.origin === app.origin) return false
      const loopback = host => host === '127.0.0.1' || host === 'localhost' || host === '[::1]'
      if (parsed.port === app.port && parsed.protocol === app.protocol && loopback(parsed.hostname) && loopback(app.hostname)) return false
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.$/u, '').toLowerCase()
    if (
      host === '169.254.169.254' || host === '169.254.170.2' || host === '100.100.100.200' || host === '168.63.129.16'
      || host === 'metadata.google.internal' || host === 'metadata.goog' || host === 'fd00:ec2::254'
      || host.startsWith('::ffff:169.254.') || host.startsWith('::ffff:a9fe:')
      || host.startsWith('::ffff:100.100.100.200') || host.startsWith('::ffff:a83f:')
      || host.startsWith('fe80:') || host.startsWith('febf:')
    ) return false
    return true
  } catch {
    return false
  }
}

export function handleChatLinkClick(event, ctx) {
  if (links) return links.onChatLinkClick(event, ctx)
  const loading = loadSidebarLinks()
  const href = pendingMarkdownHref(event)
  if (!href) return false
  let pref = 'sidebar'
  try {
    pref = globalThis.localStorage?.getItem?.('ds-bot:chat-link-opening') === 'system' ? 'system' : 'sidebar'
  } catch {}
  if (pref !== 'sidebar') return false
  const roster = ctx?.snapshots?.roster?.()
  const surface = ctx?.snapshots?.surface?.()
  const ui = ctx?.snapshots?.ui?.()
  const shown = ctx?.snapshots?.shown?.()
  if (surface?.mode !== 'bot' || roster?.browser !== true || typeof globalThis.dsBotApp?.setSidebarLinkContext !== 'function') return false
  if (blockedByUi(ui)) return false
  if (shown !== ctx?.sessionId || typeof shown !== 'string' || !roster?.byId?.[shown] || roster?.roomsById?.[shown]) return false
  if (typeof ctx?.actions?.browserOpenUrlResult !== 'function') return false
  try {
    const parsed = new URL(href)
    const host = parsed.hostname.replace(/\.$/u, '').toLowerCase()
    if (host === 'bots.local' || host === 'bot.mention.invalid') return false
  } catch {
    return false
  }
  event.preventDefault()
  const deferredEvent = cloneClickEvent(event)
  void Promise.resolve(loading).then(mod => {
    if (mod) mod.onChatLinkClick(deferredEvent, ctx)
    else if (isSafeExternalFallback(href)) ctx?.actions?.openExternalUrl?.(href)
    else ctx?.actions?.reportError?.(new Error('This address is not allowed.'), 'sidebar-link')
  })
  return true
}

export function handleClassicPreviewClick(event, ctx) {
  if (links) {
    links.onClassicPreviewClick(event, ctx)
    return
  }
  const loading = loadSidebarLinks()
  if (!ctx?.sessionId || typeof ctx?.actions?.browserOpenUrlResult !== 'function') return
  const href = pendingMarkdownHref(event)
  if (!href) return
  try {
    const parsed = new URL(href)
    const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.$/u, '').toLowerCase()
    const isLocal = host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '0.0.0.0' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
      || ((/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) || /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host) || /^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host)) && parsed.port !== '' && parsed.port !== '80' && parsed.port !== '443')
    if (!isLocal) return
  } catch {
    return
  }
  event.preventDefault()
  const deferredEvent = cloneClickEvent(event)
  void Promise.resolve(loading).then(mod => {
    if (mod) mod.onClassicPreviewClick(deferredEvent, ctx)
    else if (isSafeExternalFallback(href)) ctx?.actions?.openExternalUrl?.(href)
    else ctx?.actions?.reportError?.(new Error('This address is not allowed.'), 'sidebar-link')
  })
}

loadSidebarLinks()
