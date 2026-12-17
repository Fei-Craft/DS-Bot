// Sidebar link routing for the standalone desktop app: the native link menu's owner
// context and the chat transcript's plain-left-click default.
import { readChatLinkOpening } from '../../../ds-bot/src/client/storage.js'

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u
const METADATA_HOST_RE = /^(169\.254\.\d+\.\d+|\[fd00:ec2::254\]|metadata\.google\.internal)$/i
const LOOPBACK = new Set(['localhost', '0.0.0.0', '[::1]', '[::]', '[::ffff:7f00:1]'])
const MENTION_HOSTS = new Set(['bots.local', 'bot.mention.invalid'])

function isAppHost(url, origin) {
  if (!origin) return false
  let base
  try { base = new URL(origin) } catch { return false }
  if (url.port !== base.port) return false
  const name = url.hostname.replace(/\.$/u, '').toLowerCase()
  const host = base.hostname.replace(/\.$/u, '').toLowerCase()
  return name === host || LOOPBACK.has(name) || name.endsWith('.localhost') || /^127\./u.test(name)
}

/** The normalized http(s) URL when a link may go to a Bot's sidebar browser, else null. */
export function sidebarLinkUrl(raw, origin) {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return null
  const text = raw.trim()
  if (!/^https?:\/\//iu.test(text)) return null
  let url
  try { url = new URL(text) } catch { return null }
  if (url.username !== '' || url.password !== '') return null
  const host = url.hostname.replace(/\.$/u, '').toLowerCase()
  if (MENTION_HOSTS.has(host) || METADATA_HOST_RE.test(host)) return null
  if (isAppHost(url, origin)) return null
  return url.href
}

/** Overlays that cover or hide the conversation, so no chat link is on screen. */
export function sidebarLinksBlockedByUi(ui) {
  if (!ui) return false
  return Boolean(
    ui.settings || ui.newChat || ui.inbox === true || ui.chatCovered === true
    || ui.palette || ui.groupSearch || ui.exchange || ui.groupActivity || ui.voice
    || ui.memory || ui.shortcuts === true || ui.releaseNotes || ui.signIn
    || ui.pendingOpen || ui.leftDrawer === true,
  )
}

/** The Bot whose chat is on screen and may own sidebar links, else null. */
export function resolveSidebarLinkBotId({ surface, roster, ui, shown, bridge, actions }) {
  if (surface?.mode !== 'bot' || roster?.browser !== true) return null
  if (typeof bridge?.setSidebarLinkContext !== 'function') return null
  if (typeof actions?.browserOpenUrl !== 'function') return null
  if (typeof shown !== 'string' || shown === '') return null
  if (roster.roomsById?.[shown]) return null
  if (sidebarLinksBlockedByUi(ui)) return null
  const bot = roster.byId?.[shown]
  return bot && typeof bot.id === 'string' && bot.id !== '' ? bot.id : null
}

function fallbackExternal(actions, url) {
  try { actions?.openExternalUrl?.(url) } catch { /* ignore */ }
}

/** Route a plain unmodified left click on a chat Markdown/inline-code link. */
export function interceptChatLinkClick(event, { botId, actions, origin, preference = readChatLinkOpening() } = {}) {
  if (!event || event.defaultPrevented || event.button > 0) return false
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return false
  if (preference !== 'sidebar' || !botId || typeof actions?.browserOpenUrl !== 'function') return false
  const node = event.target?.nodeType === 1 ? event.target : event.target?.parentElement
  const anchor = node?.closest?.('a')
  if (!anchor || !anchor.closest?.('.md_markdown')) return false
  const href = anchor.getAttribute?.('href') ?? anchor.href ?? ''
  const url = sidebarLinkUrl(href, origin)
  if (!url) return false
  event.preventDefault()
  const fallback = () => fallbackExternal(actions, url)
  let pending
  try { pending = actions.browserOpenUrl(botId, url) } catch {
    fallback()
    return true
  }
  void Promise.resolve(pending).then(ok => { if (ok !== true) fallback() }, fallback)
  return true
}

/** Listen for the native link menu's sidebar request; returns the unsubscribe function. */
export function bindSidebarLinkBridge({ bridge, getContext, getOrigin, actions }) {
  const off = bridge?.onOpenSidebarLink?.((payload) => {
    const { botId, url } = payload ?? {}
    if (typeof botId !== 'string' || botId === '' || typeof url !== 'string') return
    if (getContext?.() !== botId) return
    const safe = sidebarLinkUrl(url, getOrigin?.())
    if (!safe) return
    try {
      void Promise.resolve(actions?.browserOpenUrl?.(botId, safe)).catch(() => {})
    } catch { /* ignore */ }
  })
  return typeof off === 'function' ? off : () => {}
}
