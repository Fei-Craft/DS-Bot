import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative as relativePath, resolve, sep } from 'node:path'
import { WebSocketServer } from 'ws'
import { allowedNavigation } from './bot-browser.mjs'

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const PLAYWRIGHT_ARTIFACT_PREFIX = 'playwright-artifacts-'
const DSB_DOWNLOAD_STAGING_PREFIX = 'dsb-browser-downloads-'
const isApprovedTempStagingName = name => name.startsWith(PLAYWRIGHT_ARTIFACT_PREFIX) || name.startsWith(DSB_DOWNLOAD_STAGING_PREFIX)
const MAX_LIVE_VIEWS = 4
const IDLE_EVICT_MS = 5 * 60_000
const MAX_TABS_PER_BOT = 12
const MAX_CONSOLE_ERRORS = 20
const CONSOLE_PUBLISH_DEBOUNCE_MS = 120
const PERSIST_DEBOUNCE_MS = 400
const SHIELD_MAX_CRASHES = 3
const SHIELD_CRASH_WINDOW_MS = 10_000
// Transparent input shield over a locked Bot tab: native WebContentsView stacking
// intercepts OS mouse/wheel/context-menu/keyboard (including IME) without touching
// CDP commands on the underlying tab, which hooks could not tell apart.
const SHIELD_URL = `data:text/html;charset=utf-8,${encodeURIComponent(
  '<!doctype html><meta charset="utf-8"><style>html,body{background:transparent;margin:0;padding:0;width:100%;height:100%;overflow:hidden;cursor:not-allowed;user-select:none;-webkit-user-select:none}</style>'
  + '<script>for(const t of ["wheel","contextmenu","mousedown","mouseup","click","auxclick","dblclick","keydown","keyup","keypress"])addEventListener(t,e=>{e.preventDefault();e.stopPropagation()},{capture:true,passive:false})</script>',
)}`
const rectOf = (rect, zoom = 1) => ({
  x: Math.max(0, Math.round((rect?.left ?? 0) * zoom)),
  y: Math.max(0, Math.round((rect?.top ?? 0) * zoom)),
  width: Math.max(1, Math.round((rect?.width ?? 800) * zoom)),
  height: Math.max(1, Math.round((rect?.height ?? 600) * zoom)),
})
const BOT_ID = /^session-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
export const isBotId = value => typeof value === 'string' && BOT_ID.test(value)

const MAX_DIAGNOSTIC_URL_CHARS = 256

export function redactDiagnosticUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return ''
  const trimmed = rawUrl.trim()
  if (trimmed === '') return ''
  try {
    const parsed = new URL(trimmed)
    let out
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const suffix = parsed.search ? '?<redacted>' : ''
      out = `${parsed.origin}${parsed.pathname}${suffix}`
      if (out.length > MAX_DIAGNOSTIC_URL_CHARS) {
        const budget = Math.max(16, MAX_DIAGNOSTIC_URL_CHARS - suffix.length - 1)
        out = `${out.slice(0, budget)}…${suffix}`
      }
      return out
    }
    if (parsed.protocol === 'about:' || parsed.protocol === 'chrome-error:') {
      out = parsed.href.split(/[?#]/u)[0]
      return out.length > MAX_DIAGNOSTIC_URL_CHARS ? `${out.slice(0, MAX_DIAGNOSTIC_URL_CHARS - 1)}…` : out
    }
    return `${parsed.protocol}<redacted>`
  } catch {
    return '<invalid-url>'
  }
}

export function formatDiagnosticViews(views) {
  if (!Array.isArray(views) || views.length === 0) return ''
  const items = views.map(view => {
    const flags = []
    if (view.attached) flags.push('attached')
    else if (view.recentlyAttached) flags.push('recently-attached')
    if (view.visible) flags.push('visible')
    if (view.loading) flags.push('loading')
    if (!view.live) flags.push('closed')
    const parts = [
      `bot=${view.botId}`,
      `tab=${view.tabId}`,
      ...flags,
      `url=${view.url || 'about:blank'}`,
    ]
    if (view.lastUrl && view.lastUrl !== view.url) parts.push(`last=${view.lastUrl}`)
    if (view.error) parts.push(`error=${view.error}`)
    return `[${parts.join(' ')}]`
  })
  return `DS Bot: active browser views at failure (${views.length}): ${items.join(' ')}`
}

function containsPath(root, target) {
  const relative = relativePath(resolve(root), resolve(target))
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${sep}`) && !isAbsolute(relative))
}

function isDirectChild(root, target) {
  const relative = relativePath(resolve(root), resolve(target))
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${sep}`) && !relative.includes(sep) && !isAbsolute(relative)
}

export class BotViews {
  #window
  #WebContentsView
  #guests
  #origin
  #devTools
  #views = new Map()
  // Evicted tabs kept alive in the UI tab strip and lazily recreated when shown or operated on.
  #dormant = new Map()
  #tokens = new Map()
  #clients = new Map()
  #drainingClients = new Map()
  #server
  #wss
  #address
  #onChange
  #onInputShortcut
  #onProxyLogin
  #downloadPaths = new Map()
  #downloadRoots = new Map()
  #statePath
  #saved = {}
  #active = new Map()
  #held = new Set()
  #locked = new Set()
  #shieldView = null
  #shieldAttached = false
  #shieldWindow = null
  #shieldTabId = null
  #shieldBounds = null
  #shieldVisible = false
  #shieldZDirty = false
  #shieldCrashCount = 0
  #shieldLastCrashAt = 0
  #shieldDisabledUntil = 0
  #shieldCooldownTimer = null
  #shieldCrashWindowMs
  #cdpCommandTimeoutMs
  #focusWindow = null
  #onWindowFocus = () => this.#focusShieldIfNeeded()
  #covered = false
  #windowHidden = false
  #systemPaused = false
  // The tabs whose view waits for a window to belong to.
  #waiting = new Set()
  #maxLiveViews
  #idleMs
  #maxTabsPerBot
  #persistDebounceMs
  #useSeq = 0
  #idleTimer = null
  #persistTimer = null
  #persistChain = Promise.resolve()
  #persistGen = 0
  #lastPersistedJson = null
  #disposed = false

  constructor({
    window, WebContentsView, guests, origin, devTools = false, onChange = () => {}, onInputShortcut = () => false, onProxyLogin = () => null, statePath,
    maxLiveViews = MAX_LIVE_VIEWS, idleMs = IDLE_EVICT_MS, maxTabsPerBot = MAX_TABS_PER_BOT,
    persistDebounceMs = PERSIST_DEBOUNCE_MS,
    shieldCrashWindowMs = SHIELD_CRASH_WINDOW_MS,
    cdpCommandTimeoutMs = 20_000,
  }) {
    this.#window = window
    this.#WebContentsView = WebContentsView
    this.#guests = guests
    this.#origin = origin
    this.#devTools = devTools
    this.#onChange = onChange
    this.#onInputShortcut = onInputShortcut
    this.#onProxyLogin = onProxyLogin
    this.#statePath = statePath
    this.#shieldCrashWindowMs = Math.max(10, Number(shieldCrashWindowMs) || SHIELD_CRASH_WINDOW_MS)
    this.#cdpCommandTimeoutMs = Math.max(50, Number(cdpCommandTimeoutMs) || 20_000)
    this.#maxLiveViews = maxLiveViews
    this.#idleMs = idleMs
    this.#maxTabsPerBot = maxTabsPerBot
    this.#persistDebounceMs = persistDebounceMs
    if (statePath !== undefined) {
      try {
        const stored = JSON.parse(readFileSync(statePath, 'utf8'))
        if (stored && typeof stored === 'object' && stored.bots && typeof stored.bots === 'object') {
          const bots = {}
          let changed = false
          for (const [botId, saved] of Object.entries(stored.bots)) {
            if (!saved || !Array.isArray(saved.tabs)) { changed = true; continue }
            const tabs = saved.tabs.flatMap(tab => {
              if (!tab || typeof tab.tabId !== 'string' || tab.tabId.length === 0) { changed = true; return [] }
              const url = typeof tab.url === 'string' ? tab.url : 'about:blank'
              const safeUrl = allowedNavigation(url, this.#origin()) ? url : 'about:blank'
              const title = safeUrl === url && typeof tab.title === 'string' ? tab.title : ''
              if (safeUrl !== url || title !== tab.title) changed = true
              return [{ tabId: tab.tabId, url: safeUrl, title }]
            })
            const active = tabs.some(tab => tab.tabId === saved.active) ? saved.active : tabs[0]?.tabId ?? null
            if (tabs.length !== saved.tabs.length || active !== saved.active) changed = true
            if (tabs.length === 0) { changed = true; continue }
            bots[botId] = { tabs, active }
          }
          if (Object.keys(bots).length !== Object.keys(stored.bots).length) changed = true
          this.#saved = bots
          if (changed) this.#persistSync()
          else this.#lastPersistedJson = this.#serializeState()
        }
      } catch {}
    }
    this.#server = createServer((_request, response) => { response.writeHead(404).end() })
    this.#wss = new WebSocketServer({ noServer: true })
    this.#server.on('upgrade', (request, socket, head) => {
      const peer = request.socket.remoteAddress
      const token = /^\/devtools\/browser\/([a-f0-9]{64})$/u.exec(request.url ?? '')?.[1]
      if (request.headers.origin !== undefined || !LOOPBACK.has(peer) || token === undefined || !this.#tokens.has(token)) {
        socket.destroy()
        return
      }
      this.#wss.handleUpgrade(request, socket, head, client => {
        this.#wss.emit('connection', client, request, this.#tokens.get(token))
      })
    })
    this.#wss.on('connection', (client, _request, botId) => this.#connect(client, botId))
    this.#server.listen(0, '127.0.0.1')
    this.#server.on('listening', () => { this.#address = this.#server.address() })
    if (Number.isFinite(this.#idleMs) && this.#idleMs > 0) {
      const interval = Math.min(Math.max(Math.floor(this.#idleMs / 3), 50), 60_000)
      this.#idleTimer = setInterval(() => this.#evictIdle(), interval)
      this.#idleTimer.unref?.()
    }
  }

  create(botId, { url = 'about:blank', createdByBot = false, openerId, tabId: requestedTabId, activate = true, adopt = false } = {}) {
    if (typeof botId !== 'string' || botId === '' || botId === 'undefined' || botId === 'null') throw new Error('Browser tab needs a Bot id')
    const tabId = requestedTabId ?? randomUUID()
    if (typeof tabId !== 'string' || tabId === '' || tabId === 'undefined' || tabId === 'null') throw new Error('Browser tab needs a tab id')
    const existing = this.#views.get(tabId)
    if (existing) {
      if (existing.botId !== botId) throw new Error('Browser tab belongs to another Bot')
      this.#touch(existing)
      return existing
    }
    const dormant = this.#dormant.get(tabId)
    const wasDormant = dormant !== undefined
    if (dormant && dormant.botId !== botId) throw new Error('Browser tab belongs to another Bot')
    // Adoption of an existing native view (e.g. a popup) must never recreate a tab
    // that already closed while the renderer's IPC was in flight.
    if (adopt && !dormant) return null
    if (dormant) this.#dormant.delete(tabId)
    const view = new this.#WebContentsView({ webPreferences: this.#webPreferences(botId) })
    try {
      return this.#attachEntry(view, {
        botId, tabId, url: url || dormant?.url || 'about:blank', createdByBot,
        openerId: openerId ?? dormant?.openerId,
        cdpOpenerId: dormant?.cdpOpenerId, canAccessOpener: dormant?.canAccessOpener ?? true,
        activate, dormant, wasDormant, loadUrl: true,
      })
    } catch (error) {
      const partial = this.#views.get(tabId)
      if (partial) {
        try { this.#teardownEntry(partial, { closeContents: true }) } catch {}
      } else {
        const wc = view?.webContents
        try { if (wc && !wc.isDestroyed?.()) wc.close?.({ waitForBeforeUnload: false }) } catch {}
        try { if (wc && !wc.isDestroyed?.()) wc.destroy?.() } catch {}
        if (wasDormant && !this.#views.has(tabId)) {
          this.#dormant.set(tabId, dormant)
          this.#persist()
        }
      }
      throw error
    }
  }

  #webPreferences(botId) {
    const { partition } = this.#guests.storageFor(`bot:${botId}`)
    return {
      partition, nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
      contextIsolation: true, sandbox: true, webSecurity: true, allowRunningInsecureContent: false,
      webviewTag: false, plugins: false, navigateOnDragDrop: false,
      // Keep native OS modal JS dialogs disabled on Electron Bot views so untrusted pages
      // cannot freeze the desktop window with alert() bombs when debugger is detached or before Page.enable.
      disableDialogs: true,
      backgroundThrottling: false,
      devTools: this.#devTools,
    }
  }

  #attachEntry(view, {
    botId, tabId, url, createdByBot, openerId, activate = true, dormant, wasDormant = false, loadUrl = true, loadOptions = null, initialLoading = false,
    cdpOpenerId = openerId ?? null, canAccessOpener = true,
  }) {
    const entry = {
      tabId, botId, view, createdByBot, openerId, cdpOpenerId, canAccessOpener, shown: false, visibleNow: false,
      blankHasContent: false, blankCheckGen: 0, waitingSurvivor: false,
      bounds: rectOf(null),
      favicon: dormant?.favicon ?? null,
      fallbackUrl: url || dormant?.url || 'about:blank',
      lastNavigatedUrl: url || dormant?.url || 'about:blank',
      fallbackTitle: dormant?.title ?? '',
      sessions: new Map(), sessionMaps: new Map(), detachedChildSessions: new Set(), downloads: new Map(),
      lastAttachedAt: 0,
      downloadPath: this.#downloadPaths.get(botId), mainFrameId: undefined,
      debuggerWired: false, debuggerAttached: false, pendingNativeDetaches: 0,
      previewEmulating: false,
      previewAppearance: dormant?.previewAppearance ?? 'system',
      desiredPreviewAppearance: dormant?.previewAppearance ?? 'system',
      previewZoom: dormant?.previewZoom ?? 1,
      previewEmulationGen: 0,
      previewProcessGen: 0,
      previewEmulationQueue: Promise.resolve(),
      picking: false,
      pickingGen: 0,
      suppressNextEscUp: false,
      consoleErrors: [],
      consolePublishTimer: null,
      initialLoading, rawInitialLoad: Promise.resolve(), initialLoad: Promise.resolve(),
      busy: 0,
      lastUsedAt: Date.now(), lastUsedSeq: ++this.#useSeq,
    }
    this.#views.set(tabId, entry)
    const owner = this.#window()
    if (owner !== undefined && owner !== null && !owner.isDestroyed?.()) {
      owner.contentView.addChildView(view)
      this.#shieldZDirty = true
    } else {
      entry.waitingSurvivor = true
      this.#waiting.add(tabId)
    }
    view.setBounds(rectOf(null))
    const contents = view.webContents
    contents.setZoomMode?.('isolated')
    this.#applyVisibility(entry)
    contents.on('did-navigate', () => {
      const navigated = contents.getURL()
      if (navigated) {
        entry.lastNavigatedUrl = navigated
        entry.fallbackTitle = ''
        entry.initialLoading = false
      }
      if (entry.previewZoom !== 1 && typeof contents.setZoomFactor === 'function') contents.setZoomFactor(entry.previewZoom)
      if (entry.desiredPreviewAppearance !== 'system') void this.#applyPreviewEmulation(entry, entry.desiredPreviewAppearance, { internal: true }).catch(() => {})
      this.#publish(entry)
      this.#checkBlankContent(entry)
    })
    contents.on('did-navigate-in-page', () => {
      const navigated = contents.getURL()
      if (navigated) {
        entry.lastNavigatedUrl = navigated
        entry.initialLoading = false
      }
      this.#publish(entry)
    })
    contents.on('page-title-updated', () => { this.#publish(entry); this.#checkBlankContent(entry) })
    contents.on('page-favicon-updated', (_event, favicons) => { entry.favicon = favicons?.[0] ?? null; this.#publish(entry) })
    contents.on('console-message', (event, levelArg, messageArg, lineArg, sourceArg) => {
      const rawLevel = levelArg !== undefined ? levelArg : event?.level
      if (rawLevel !== 3 && rawLevel !== 'error') return
      const rawMessage = typeof messageArg === 'string' ? messageArg : (typeof event?.message === 'string' ? event.message : '')
      const message = rawMessage.replace(/\s+/g, ' ').trim().slice(0, 300)
      if (message === '') return
      const rawSource = typeof sourceArg === 'string' ? sourceArg : (typeof event?.sourceId === 'string' ? event.sourceId : '')
      let cleanSource = rawSource
      if (/^https?:\/\//i.test(rawSource)) {
        try {
          const u = new URL(rawSource)
          cleanSource = `${u.origin}${u.pathname}`
        } catch {
          cleanSource = rawSource.split(/[?#]/)[0]
        }
      } else {
        cleanSource = rawSource.split(/[?#]/)[0]
      }
      const source = cleanSource.slice(-160)
      const rawLine = typeof lineArg === 'number' ? lineArg : (typeof event?.lineNumber === 'number' ? event.lineNumber : 0)
      const line = Number.isFinite(rawLine) && rawLine > 0 ? Math.trunc(rawLine) : 0
      entry.consoleErrors.push({ message, source, line, at: Date.now() })
      if (entry.consoleErrors.length > MAX_CONSOLE_ERRORS) {
        entry.consoleErrors.splice(0, entry.consoleErrors.length - MAX_CONSOLE_ERRORS)
      }
      this.#scheduleConsolePublish(entry)
    })
    contents.on('did-fail-load', (_event, code, description, failedUrl, isMainFrame) => {
      if (isMainFrame && code !== -3) {
        if (typeof failedUrl === 'string' && failedUrl) entry.lastNavigatedUrl = failedUrl
        entry.initialLoading = false
        entry.error = description
        this.#publish(entry)
      }
    })
    contents.on('render-process-gone', (_event, details) => {
      if (details?.reason === 'clean-exit') return
      if (this.#views.get(tabId) !== entry) return
      const reason = typeof details?.reason === 'string' && details.reason.trim() !== '' ? details.reason.trim() : 'crashed'
      entry.initialLoading = false
      entry.error = reason === 'crashed' ? 'The page crashed.' : `The page crashed (${reason}).`
      entry.picking = false
      entry.pickingGen += 1
      entry.suppressNextEscUp = false
      if (entry.consolePublishTimer !== null) {
        clearTimeout(entry.consolePublishTimer)
        entry.consolePublishTimer = null
      }
      entry.blankCheckGen += 1
      entry.previewEmulationGen += 1
      entry.previewProcessGen += 1
      entry.debuggerAttached = false
      entry.previewEmulating = false
      entry.previewAppearance = 'system'
      entry.mainFrameId = undefined
      entry.detachedChildSessions.clear()
      this.#abortEntryClients(entry, entry.error)
      const detachedSockets = new Set()
      for (const [socket, sessionMap] of [...entry.sessionMaps]) {
        const rootSessionId = entry.sessions.get(socket)
        const childRoutes = []
        for (const [id, route] of [...sessionMap]) {
          if (route.entry !== entry) continue
          if (route.nativeId) {
            childRoutes.push([id, route])
            sessionMap.delete(id)
          }
        }
        // Detach child sessions leaves-first before detaching the root session so
        // Playwright tears down child and root CDP domains cleanly instead of hanging.
        const remaining = new Map(childRoutes)
        while (remaining.size > 0) {
          const leaves = [...remaining.entries()].filter(([id]) => ![...remaining.values()].some(r => r.parentNativeId === id))
          const batch = leaves.length > 0 ? leaves : [...remaining.entries()]
          for (const [id, route] of batch) {
            remaining.delete(id)
            const parentSessionId = route.parentNativeId || rootSessionId
            this.#send(socket, {
              ...(parentSessionId ? { sessionId: parentSessionId } : {}),
              method: 'Target.detachedFromTarget',
              params: { sessionId: id },
            })
          }
        }
        if (rootSessionId) {
          detachedSockets.add(socket)
          sessionMap.delete(rootSessionId)
          entry.sessions.delete(socket)
          entry.lastAttachedAt = Date.now()
          this.#send(socket, { sessionId: rootSessionId, method: 'Inspector.targetCrashed', params: {} })
          this.#send(socket, { method: 'Target.detachedFromTarget', params: { sessionId: rootSessionId, targetId: tabId } })
        }
        entry.sessionMaps.delete(socket)
      }
      for (const [socket, rootSessionId] of [...entry.sessions]) {
        if (detachedSockets.has(socket)) continue
        entry.sessions.delete(socket)
        entry.lastAttachedAt = Date.now()
        this.#send(socket, { sessionId: rootSessionId, method: 'Inspector.targetCrashed', params: {} })
        this.#send(socket, { method: 'Target.detachedFromTarget', params: { sessionId: rootSessionId, targetId: tabId } })
      }
      if (contents.debugger?.isAttached?.() === true) {
        try { contents.debugger.detach() } catch {}
      }
      this.#publish(entry)
    })
    contents.on('did-start-loading', () => this.#publish(entry))
    contents.on('did-stop-loading', () => { entry.initialLoading = false; this.#publish(entry); this.#checkBlankContent(entry) })
    contents.on('dom-ready', () => this.#checkBlankContent(entry))
    contents.on('did-start-navigation', event => {
      if (event.isMainFrame && typeof event.url === 'string' && event.url) {
        entry.lastNavigatedUrl = event.url
      }
      if (event.isMainFrame && !event.isSameDocument) {
        entry.error = null
        entry.picking = false
        entry.pickingGen += 1
        entry.suppressNextEscUp = false
        entry.consoleErrors = []
        if (entry.consolePublishTimer !== null) {
          clearTimeout(entry.consolePublishTimer)
          entry.consolePublishTimer = null
        }
        this.#publish(entry)
      }
    })
    contents.on('will-navigate', (event, target) => { if (!allowedNavigation(target, this.#origin())) event.preventDefault() })
    contents.on('will-redirect', (event, target) => { if (!allowedNavigation(target, this.#origin())) event.preventDefault() })
    contents.on('will-frame-navigate', event => {
      if (event.isMainFrame && !allowedNavigation(event.url, this.#origin())) event.preventDefault()
    })
    contents.setWindowOpenHandler(details => this.#popupWindowResponse(tabId, entry, details))
    contents.on('will-attach-webview', event => event.preventDefault())
    contents.on('before-input-event', (event, input) => {
      const type = String(input?.type ?? '')
      if (entry.suppressNextEscUp && input?.key === 'Escape' && type === 'keyUp') {
        entry.suppressNextEscUp = false
        event.preventDefault()
        return
      }
      if (entry.picking) {
        if (type === 'keyDown' || type === 'rawKeyDown' || type === 'keyUp' || type === 'char') {
          event.preventDefault()
          if (input?.key === 'Escape' && (type === 'keyDown' || type === 'rawKeyDown')) {
            const gen = entry.pickingGen
            entry.suppressNextEscUp = true
            void Promise.resolve(contents.executeJavaScript('try{window.__dsbPickerCancel?.()}catch{}'))
              .catch(() => {})
              .finally(() => {
                if (entry.pickingGen === gen) entry.picking = false
              })
          }
          return
        }
      }
      if (this.#onInputShortcut(input) === true) event.preventDefault()
    })
    contents.on('login', (event, details, authInfo, callback) => {
      event.preventDefault()
      const creds = authInfo?.isProxy ? this.#onProxyLogin(details, authInfo) : null
      if (creds) callback(creds.username, creds.password)
      else callback()
    })
    contents.on('focus', () => {
      if (this.#isBotLocked(entry.botId)) this.#focusShield()
    })
    contents.on('destroyed', () => {
      if (this.#disposed || this.#views.get(tabId) !== entry) return
      if (!entry.waitingSurvivor) {
        const ownerWindow = this.#window()
        if (!ownerWindow || ownerWindow.isDestroyed?.()) return
      }
      this.#teardownEntry(entry, { closeContents: false, fromDestroyed: true })
    })
    this.#guests.setDownloadHandler(`bot:${botId}`, (event, item, source) => {
      const target = [...this.#views.values()].find(value => value.botId === botId && value.view?.webContents === source)
      if (!target) { event.preventDefault(); return }
      this.#download(target, event, item)
    })
    const initialInfo = this.#targetInfo(entry)
    entry.lastPublishedTargetUrl = initialInfo.url
    entry.lastPublishedTargetTitle = initialInfo.title
    const clients = this.#clients.get(botId) ?? []
    for (const client of clients) {
      if (client.discover) this.#send(client.socket, { method: 'Target.targetCreated', params: { targetInfo: initialInfo } })
      if (client.autoAttach) client.attach(entry)
    }
    if (activate) this.#active.set(botId, tabId)
    if (loadUrl) {
      entry.initialLoading = wasDormant && url !== 'about:blank'
      let rawLoad
      try { rawLoad = loadOptions ? Promise.resolve(contents.loadURL(url, loadOptions)) : Promise.resolve(contents.loadURL(url)) } catch (error) { rawLoad = Promise.reject(error) }
      entry.rawInitialLoad = rawLoad
      entry.initialLoad = rawLoad.then(
        () => {
          entry.initialLoading = false
          if (wasDormant && this.#views.get(tabId) === entry && !contents.isDestroyed()) {
            if (entry.previewZoom !== 1 && typeof contents.setZoomFactor === 'function') contents.setZoomFactor(entry.previewZoom)
            if (entry.desiredPreviewAppearance !== 'system') void this.#applyPreviewEmulation(entry, entry.desiredPreviewAppearance, { internal: true }).catch(() => {})
          }
        },
        () => { entry.initialLoading = false },
      )
    }
    this.#remember(entry)
    this.#onChange({ type: wasDormant ? 'changed' : 'created', ...this.#state(entry) })
    this.#persist()
    this.#evictOverflow(tabId)
    this.#syncShield()
    return entry
  }

  #popupWindowResponse(openerTabId, openerEntry, details) {
    const target = typeof details?.url === 'string' && details.url !== '' ? details.url : 'about:blank'
    const allowedTarget = target === 'about:blank' || allowedNavigation(target, this.#origin())
    if (
      this.#views.get(openerTabId) !== openerEntry || !this.#liveContents(openerEntry)
      || !allowedTarget || this.#botTabCount(openerEntry.botId) >= this.#maxTabsPerBot
    ) {
      return { action: 'deny' }
    }
    const botId = openerEntry.botId
    return {
      action: 'allow',
      overrideBrowserWindowOptions: { webPreferences: this.#webPreferences(botId) },
      createWindow: options => this.#createPopupWindow(openerTabId, details, options ?? {}),
    }
  }

  #popupLoadOptions(details) {
    const loadOptions = {}
    const referrer = details?.referrer
    if (typeof referrer === 'string' && referrer !== '') loadOptions.httpReferrer = referrer
    else if (referrer && typeof referrer === 'object' && typeof referrer.url === 'string' && referrer.url !== '') loadOptions.httpReferrer = referrer
    const postBody = details?.postBody
    if (postBody != null) {
      const rawData = postBody.data
      if (Array.isArray(rawData)) loadOptions.postData = rawData
      else if (Buffer.isBuffer(rawData)) loadOptions.postData = [{ type: 'rawData', bytes: rawData }]
      else if (rawData === undefined || rawData === null) loadOptions.postData = []
      else return null
      const rawType = typeof postBody.contentType === 'string' && postBody.contentType !== '' ? postBody.contentType : 'application/x-www-form-urlencoded'
      if (/[\r\n]/.test(rawType)) return null
      const rawBoundary = typeof postBody.boundary === 'string' ? postBody.boundary : ''
      if (/[\r\n]/.test(rawBoundary)) return null
      const contentType = rawBoundary !== '' && !/boundary=/i.test(rawType)
        ? `${rawType}; boundary=${rawBoundary}`
        : rawType
      loadOptions.extraHeaders = `Content-Type: ${contentType}\n`
    } else if (String(details?.method ?? '').toUpperCase() === 'POST') {
      loadOptions.postData = []
    }
    return loadOptions
  }

  #createPopupWindow(openerTabId, details, options) {
    const precreated = options?.webContents ?? null
    const fail = () => {
      const wc = precreated
      try { if (wc && !wc.isDestroyed?.()) wc.close?.({ waitForBeforeUnload: false }) } catch {}
      try { if (wc && !wc.isDestroyed?.()) wc.destroy?.() } catch {}
      // Verified on Electron 44: when options.webContents is supplied, createWindow() MUST return
      // that exact WebContents identity (returning null throws uncaught "Invalid webContents.
      // Created window should be connected to webContents passed with options object."). Returning
      // the already-destroyed precreated instance cleanly aborts the popup with zero uncaught error.
      return precreated ?? null
    }
    const openerEntry = this.#views.get(openerTabId)
    const target = typeof details?.url === 'string' && details.url !== '' ? details.url : 'about:blank'
    const allowedTarget = target === 'about:blank' || allowedNavigation(target, this.#origin())
    if (
      !openerEntry || !this.#liveContents(openerEntry) || !allowedTarget
      || this.#botTabCount(openerEntry.botId) >= this.#maxTabsPerBot
      || (precreated && precreated.isDestroyed?.())
    ) {
      return fail()
    }
    const tabId = randomUUID()
    const loadOptions = precreated ? null : this.#popupLoadOptions(details)
    if (!precreated && loadOptions === null) return fail()
    // Follow HTML/Chromium window-feature boolean parsing (only '0'/'no'/'false' disables;
    // empty/omitted/'yes'/non-zero enables), with live precreated.opener authoritative.
    const featureEnabled = (key) => {
      let enabled = false
      for (const token of String(details?.features ?? '').toLowerCase().replace(/\s*=\s*/g, '=').split(/[\s,]+/)) {
        if (token === '') continue
        const eq = token.indexOf('=')
        const name = eq === -1 ? token : token.slice(0, eq)
        if (name !== key) continue
        if (eq === -1) { enabled = true; continue }
        const value = token.slice(eq + 1)
        if (value === '' || value === 'yes' || value === 'true') { enabled = true; continue }
        if (value === 'no' || value === 'false') { enabled = false; continue }
        const parsed = Number.parseInt(value, 10)
        enabled = !Number.isNaN(parsed) && parsed !== 0
      }
      return enabled
    }
    const noopenerRequested = featureEnabled('noopener') || featureEnabled('noreferrer')
    const nativeOpenerDetached = precreated !== null && 'opener' in precreated && precreated.opener === null
    const hasNativeOpener = precreated !== null && !noopenerRequested && !nativeOpenerDetached
    try {
      const view = precreated
        ? new this.#WebContentsView({ webContents: precreated })
        : new this.#WebContentsView({ webPreferences: this.#webPreferences(openerEntry.botId) })
      const entry = this.#attachEntry(view, {
        botId: openerEntry.botId,
        tabId,
        url: target,
        createdByBot: openerEntry.sessions.size > 0,
        openerId: openerTabId,
        cdpOpenerId: hasNativeOpener ? openerTabId : null,
        canAccessOpener: hasNativeOpener,
        activate: true,
        loadUrl: !precreated,
        loadOptions,
        initialLoading: precreated !== null && target !== 'about:blank',
      })
      return entry.view.webContents
    } catch {
      const partial = this.#views.get(tabId)
      if (partial) {
        try { this.#teardownEntry(partial, { closeContents: true }) } catch {}
      }
      return fail()
    }
  }

  #download(entry, event, item) {
    if (entry.downloadPath === undefined || entry.sessions.size === 0) {
      event.preventDefault()
      return
    }
    const downloadPath = this.#allowedDownloadPath(entry.botId, entry.downloadPath)
    if (downloadPath === undefined) {
      event.preventDefault()
      return
    }
    try {
      const guid = randomUUID()
      const savePath = join(downloadPath, guid)
      item.setSavePath(savePath)
      entry.downloads.set(guid, { item, savePath })
      this.#broadcast(entry.botId, { method: 'Browser.downloadWillBegin', params: {
        frameId: entry.tabId, guid, url: item.getURL(), suggestedFilename: item.getFilename(),
      } })
      const progress = state => this.#broadcast(entry.botId, { method: 'Browser.downloadProgress', params: {
        guid, receivedBytes: item.getReceivedBytes(), totalBytes: Math.max(0, item.getTotalBytes()),
        state: state === 'completed' ? 'completed' : state === 'interrupted' || state === 'cancelled' ? 'canceled' : 'inProgress',
      } })
      item.on('updated', (_event, state) => progress(state))
      item.once('done', (_event, state) => {
        progress(state)
        entry.downloads.delete(guid)
        if (state !== 'completed') void rm(savePath, { force: true }).catch(() => {})
      })
    } catch {
      event.preventDefault()
    }
  }

  #allowedDownloadPath(botId, requested) {
    if (typeof requested !== 'string' || !isAbsolute(requested)) return undefined
    const target = resolve(requested)
    const roots = this.#downloadRoots.get(botId) ?? []
    const allowedByRoot = roots.some(root => {
      if (containsPath(root, target)) return true
      try {
        return containsPath(realpathSync(root), target)
      } catch {
        return false
      }
    })
    const temporaryRoot = resolve(tmpdir())
    let temporaryRealRoot
    try {
      temporaryRealRoot = realpathSync(temporaryRoot)
    } catch {}
    const isArtifact = temporaryRealRoot !== undefined && [temporaryRoot, temporaryRealRoot].some(root =>
      isDirectChild(root, target) && isApprovedTempStagingName(basename(target)))
    if (!allowedByRoot && !isArtifact) return undefined
    try {
      mkdirSync(target, { recursive: true })
      const realTarget = realpathSync(target)
      const inRoot = roots.some(root => {
        try {
          return containsPath(realpathSync(root), realTarget)
        } catch {
          return false
        }
      })
      const inArtifacts = isArtifact && temporaryRealRoot !== undefined
        && isDirectChild(temporaryRealRoot, realTarget)
        && isApprovedTempStagingName(basename(realTarget))
      return inRoot || inArtifacts ? realTarget : undefined
    } catch {
      return undefined
    }
  }

  place(tabId, rect, visible = rect !== null) {
    let entry = this.#views.get(tabId)
    if (!entry) {
      const dormant = this.#dormant.get(tabId)
      if (!dormant) return false
      if (visible !== true) return true
      const url = allowedNavigation(dormant.url, this.#origin()) ? dormant.url : 'about:blank'
      entry = this.create(dormant.botId, { tabId, url, createdByBot: dormant.createdByBot })
    }
    // The renderer reports CSS pixels; native view bounds are window DIPs.
    if (rect !== null) {
      const bounds = rectOf(rect, this.#window()?.webContents?.getZoomFactor() ?? 1)
      entry.bounds = bounds
      entry.view.setBounds(bounds)
    }
    entry.shown = visible === true
    this.#applyVisibility(entry)
    if (visible === true) {
      this.#touch(entry)
      // Re-apply this tab's own zoom factor when shown so same-origin tabs never drift visually.
      this.#liveContents(entry)?.setZoomFactor?.(entry.previewZoom)
      if (this.#active.get(entry.botId) !== tabId) {
        this.#active.set(entry.botId, tabId)
        this.#remember(entry)
        this.#persist()
      }
      // Re-check async document.write() / DOM mutations on about:blank popups when shown.
      this.#checkBlankContent(entry)
    }
    this.#syncShield()
    return true
  }

  async operate(botId, action, payload = {}) {
    if (typeof botId !== 'string' || botId === '' || botId === 'undefined' || botId === 'null'
      || typeof payload.tabId !== 'string' || payload.tabId === '' || payload.tabId === 'undefined' || payload.tabId === 'null') {
      throw new Error('Browser view operation needs a valid Bot id and tab id')
    }
    if (action === 'close') return this.close(botId, payload.tabId)
    let entry = this.#views.get(payload.tabId)
    let resurrected = false
    if (!entry) {
      const dormant = this.#dormant.get(payload.tabId)
      if (dormant && dormant.botId === botId) {
        if (action === 'navigate') {
          const url = String(payload.url)
          if (!allowedNavigation(url, this.#origin())) throw new Error('This address is not allowed')
          entry = this.create(botId, { tabId: dormant.tabId, url, createdByBot: dormant.createdByBot, activate: false })
          this.#touch(entry)
          entry.busy += 1
          try {
            return await entry.rawInitialLoad
          } finally {
            entry.busy = Math.max(0, entry.busy - 1)
          }
        }
        const url = allowedNavigation(dormant.url, this.#origin()) ? dormant.url : 'about:blank'
        entry = this.create(botId, { tabId: dormant.tabId, url, createdByBot: dormant.createdByBot, activate: false })
        resurrected = true
        if (action === 'command' && payload.command === 'reload') return true
      }
    }
    entry = this.#owned(botId, payload.tabId)
    this.#touch(entry)
    entry.busy += 1
    try {
      if (resurrected && action === 'read') await entry.initialLoad
      const contents = this.#liveContents(entry)
      if (!contents) throw new Error('Browser tab is closed')
      switch (action) {
        case 'navigate': {
          const url = String(payload.url)
          if (!allowedNavigation(url, this.#origin())) throw new Error('This address is not allowed')
          entry.lastNavigatedUrl = url
          return await contents.loadURL(url)
        }
        case 'command':
          if (payload.command === 'back' && contents.canGoBack()) contents.goBack()
          else if (payload.command === 'forward' && contents.canGoForward()) contents.goForward()
          else if (payload.command === 'reload') contents.reload()
          else if (payload.command === 'stop') contents.stop()
          return true
        case 'focus':
          if (this.#isBotLocked(botId)) this.#focusShield()
          else if (this.#isVisible(entry)) contents.focus()
          return true
        case 'read': return await contents.executeJavaScript(String(payload.script))
        case 'preview': {
          const options = payload.options && typeof payload.options === 'object' ? payload.options : payload
          let stateChanged = false
          if (typeof options.picking === 'boolean') {
            entry.picking = options.picking
            entry.pickingGen += 1
            if (options.picking) entry.suppressNextEscUp = false
          }
          if (options.clearErrors === true) {
            if (entry.consolePublishTimer !== null) {
              clearTimeout(entry.consolePublishTimer)
              entry.consolePublishTimer = null
            }
            if (entry.consoleErrors.length > 0) {
              entry.consoleErrors = []
              stateChanged = true
            }
          }
          if (typeof options.zoom === 'number' && Number.isFinite(options.zoom)) {
            const factor = Math.max(0.25, Math.min(3, options.zoom))
            if (entry.previewZoom !== factor) stateChanged = true
            entry.previewZoom = factor
            if (typeof contents.setZoomFactor === 'function') contents.setZoomFactor(factor)
          }
          if (typeof options.appearance === 'string') {
            const nextAppearance = options.appearance === 'light' || options.appearance === 'dark' ? options.appearance : 'system'
            entry.desiredPreviewAppearance = nextAppearance
            await this.#applyPreviewEmulation(entry, nextAppearance)
            // Always publish authoritative appearance back so an optimistic UI update
            // reconciles immediately if debugger attachment failed and fell back to 'system'.
            stateChanged = true
          }
          if (stateChanged) this.#publishTransient(entry)
          return true
        }
        default: throw new Error('Unknown browser view operation')
      }
    } finally {
      entry.busy = Math.max(0, entry.busy - 1)
    }
  }

  #resolveNextActiveOnClose(botId, wasActive, openerId) {
    let restoredOpenerId = null
    if (wasActive && openerId) {
      const candidate = openerId
      const liveOpener = this.#views.get(candidate)
      const dormantOpener = this.#dormant.get(candidate)
      if (liveOpener && liveOpener.botId !== botId) {
        // An opener owned by another Bot is never a return target.
      } else if ((liveOpener || (dormantOpener && dormantOpener.botId === botId))
        || this.#saved[botId]?.tabs?.some(tab => tab.tabId === candidate)) {
        restoredOpenerId = candidate
        this.#active.set(botId, candidate)
        if (this.#saved[botId]) this.#saved[botId] = { ...this.#saved[botId], active: candidate }
      }
    }
    const nextActiveId = wasActive ? (this.#active.get(botId) ?? null) : null
    return { nextActiveId, restoredOpenerId }
  }

  #clearChildOpeners(botId, openerTabId) {
    for (const other of this.#views.values()) {
      if (other.botId === botId && other.cdpOpenerId === openerTabId) {
        other.cdpOpenerId = null
        other.canAccessOpener = false
      }
    }
  }

  async close(botId, tabId) {
    const dormant = this.#dormant.get(tabId)
    if (!this.#views.has(tabId) && dormant && dormant.botId === botId) {
      const wasActive = this.#active.get(botId) === tabId
      this.#dormant.delete(tabId)
      this.#dropSaved(botId, tabId)
      const { nextActiveId, restoredOpenerId } = this.#resolveNextActiveOnClose(botId, wasActive, dormant.openerId)
      this.#onChange({
        type: 'closed', botId, tabId,
        ...(wasActive && nextActiveId && nextActiveId !== tabId ? { activeTabId: nextActiveId } : {}),
        ...(restoredOpenerId ? { openerId: restoredOpenerId } : {}),
      })
      this.#persist()
      return true
    }
    const entry = this.#owned(botId, tabId)
    this.#teardownEntry(entry, { closeContents: true })
    return true
  }

  #abortEntryClients(entry, reason = 'Browser tab is closed') {
    for (const client of this.#clients.get(entry.botId) ?? []) {
      client.abortEntrySessions?.(entry, reason)
    }
    for (const client of this.#drainingClients.get(entry.botId) ?? []) {
      client.abortEntrySessions?.(entry, reason)
    }
  }

  #detachDestroyedEntry(entry) {
    const { botId, tabId } = entry
    this.#abortEntryClients(entry, 'Browser tab is closed')
    for (const [socket, sessionMap] of [...entry.sessionMaps]) {
      const childRoutes = []
      for (const [id, route] of [...sessionMap]) {
        if (route.entry !== entry) continue
        if (route.nativeId) {
          childRoutes.push([id, route])
          sessionMap.delete(id)
        }
      }
      const remaining = new Map(childRoutes)
      while (remaining.size > 0) {
        const leaves = [...remaining.entries()].filter(([id]) => ![...remaining.values()].some(r => r.parentNativeId === id))
        const batch = leaves.length > 0 ? leaves : [...remaining.entries()]
        for (const [id, route] of batch) {
          this.#send(socket, {
            method: 'Target.detachedFromTarget',
            params: { sessionId: id },
            ...(route.parentNativeId ? { sessionId: route.parentNativeId } : entry.sessions.get(socket) ? { sessionId: entry.sessions.get(socket) } : {}),
          })
          remaining.delete(id)
        }
      }
      const rootSessionId = entry.sessions.get(socket)
      if (rootSessionId) sessionMap.delete(rootSessionId)
    }
    for (const [socket, sessionId] of entry.sessions) {
      this.#send(socket, { method: 'Target.detachedFromTarget', params: { sessionId, targetId: tabId } })
    }
    for (const client of this.#clients.get(botId) ?? []) {
      if (client.discover) this.#send(client.socket, { method: 'Target.targetDestroyed', params: { targetId: tabId } })
    }
    for (const { item } of entry.downloads.values()) { try { item.cancel?.() } catch {} }
    entry.downloads.clear()
    if (entry.consolePublishTimer !== null) {
      clearTimeout(entry.consolePublishTimer)
      entry.consolePublishTimer = null
    }
    entry.sessions.clear()
    entry.sessionMaps.clear()
    this.#releaseDebugger(entry, { resetForPreview: false })
    this.#clearChildOpeners(botId, tabId)
    const wasActive = this.#active.get(botId) === tabId
    this.#views.delete(tabId)
    this.#waiting.delete(tabId)
    if (wasActive) this.#active.delete(tabId)
    const { nextActiveId, restoredOpenerId } = this.#resolveNextActiveOnClose(botId, wasActive, entry.openerId)
    this.#onChange({
      type: 'closed', botId, tabId,
      ...(wasActive && nextActiveId && nextActiveId !== tabId ? { activeTabId: nextActiveId } : {}),
      ...(restoredOpenerId ? { openerId: restoredOpenerId } : {}),
    })
  }

  #teardownEntry(entry, { closeContents = true, fromDestroyed = false } = {}) {
    const { botId, tabId } = entry
    if (this.#views.get(tabId) !== entry) return false
    const wasVisible = entry.visibleNow === true
    const liveContents = this.#liveContents(entry)
    const wasFocused = liveContents !== null
      && (typeof liveContents.isFocused === 'function' ? liveContents.isFocused() : wasVisible)
    // Abort any in-flight CDP commands across all connected clients BEFORE removing session
    // routes so closing/destroying a hung tab unblocks drain() immediately instead of waiting
    // for #cdpCommandTimeoutMs (20s).
    this.#abortEntryClients(entry, 'Browser tab is closed')
    // Detach child CDP sessions leaves-first before detaching root session, and remove all
    // entry routes from every client's sessions Map so no stale route leaks on self-close.
    for (const [socket, sessionMap] of [...entry.sessionMaps]) {
      const childRoutes = []
      for (const [id, route] of [...sessionMap]) {
        if (route.entry !== entry) continue
        if (route.nativeId) {
          childRoutes.push([id, route])
          sessionMap.delete(id)
        }
      }
      const remaining = new Map(childRoutes)
      while (remaining.size > 0) {
        const leaves = [...remaining.entries()].filter(([id]) => ![...remaining.values()].some(r => r.parentNativeId === id))
        const batch = leaves.length > 0 ? leaves : [...remaining.entries()]
        for (const [id, route] of batch) {
          this.#send(socket, {
            method: 'Target.detachedFromTarget',
            params: { sessionId: id },
            ...(route.parentNativeId ? { sessionId: route.parentNativeId } : entry.sessions.get(socket) ? { sessionId: entry.sessions.get(socket) } : {}),
          })
          remaining.delete(id)
        }
      }
      const rootSessionId = entry.sessions.get(socket)
      if (rootSessionId) sessionMap.delete(rootSessionId)
    }
    for (const [socket, sessionId] of entry.sessions) {
      this.#send(socket, { method: 'Target.detachedFromTarget', params: { sessionId, targetId: tabId } })
    }
    for (const client of this.#clients.get(botId) ?? []) {
      if (client.discover) this.#send(client.socket, { method: 'Target.targetDestroyed', params: { targetId: tabId } })
    }
    for (const { item } of entry.downloads.values()) { try { item.cancel?.() } catch {} }
    entry.downloads.clear()
    const wasActive = this.#active.get(botId) === tabId
    this.#views.delete(tabId)
    this.#waiting.delete(tabId)
    this.#dormant.delete(tabId)
    this.#clearChildOpeners(botId, tabId)
    this.#dropSaved(botId, tabId)
    const { nextActiveId, restoredOpenerId } = this.#resolveNextActiveOnClose(botId, wasActive, entry.openerId)
    try { this.#window()?.contentView.removeChildView(entry.view) } catch {}
    if (entry.consolePublishTimer !== null) {
      clearTimeout(entry.consolePublishTimer)
      entry.consolePublishTimer = null
    }
    entry.sessions.clear()
    entry.sessionMaps.clear()
    entry.blankCheckGen += 1
    entry.previewEmulating = false
    entry.previewEmulationGen += 1
    entry.previewProcessGen += 1
    this.#releaseDebugger(entry)
    if (closeContents) this.#liveContents(entry)?.close({ waitForBeforeUnload: false })
    if (((wasVisible && wasFocused) || (fromDestroyed && wasVisible)) && !this.#isBotLocked(botId)) this.#returnFocusToWindow()
    this.#syncShield()
    this.#onChange({
      type: 'closed', botId, tabId,
      ...(wasActive && nextActiveId && nextActiveId !== tabId ? { activeTabId: nextActiveId } : {}),
      ...(restoredOpenerId ? { openerId: restoredOpenerId } : {}),
    })
    this.#persist()
    return true
  }

  async forget(botId) {
    for (const [token, id] of this.#tokens) if (id === botId) this.#tokens.delete(token)
    const clients = new Set([
      ...(this.#clients.get(botId) ?? []),
      ...(this.#drainingClients.get(botId) ?? []),
    ])
    for (const client of clients) {
      void client.end?.()
      try { client.socket.close() } catch {}
      try { client.socket.terminate?.() } catch {}
    }
    this.#clients.delete(botId)
    this.#drainingClients.delete(botId)
    for (const entry of [...this.#views.values()]) if (entry.botId === botId) await this.close(botId, entry.tabId)
    for (const [tabId, dormant] of [...this.#dormant]) {
      if (dormant.botId === botId) {
        this.#dormant.delete(tabId)
        this.#onChange({ type: 'closed', botId, tabId })
      }
    }
    this.#downloadPaths.delete(botId)
    this.#downloadRoots.delete(botId)
    this.#held.delete(botId)
    this.#locked.delete(botId)
    this.#syncShield()
    this.#active.delete(botId)
    delete this.#saved[botId]
    this.#persist()
  }

  async endpoint(botId, { downloadRoots } = {}) {
    if (this.#held.has(botId)) throw new Error('The user has taken over this browser.')
    if (downloadRoots !== undefined) {
      if (!Array.isArray(downloadRoots) || downloadRoots.length > 4 || !Array.from(downloadRoots).every(root => typeof root === 'string' && isAbsolute(root))) {
        throw new Error('Invalid browser download roots.')
      }
      this.#downloadRoots.set(botId, [...new Set(downloadRoots.map(root => resolve(root)))])
      this.#downloadPaths.delete(botId)
      for (const entry of this.#views.values()) if (entry.botId === botId) entry.downloadPath = undefined
    }
    if (!this.#address) await new Promise(resolve => this.#server.once('listening', resolve))
    for (const entry of this.#views.values()) if (entry.botId === botId) this.#touch(entry)
    if (this.sync(botId).length === 0) {
      const saved = this.#saved[botId]
      const restored = saved?.tabs?.find(tab => tab.tabId === saved.active) ?? saved?.tabs?.[0]
      const url = restored && allowedNavigation(restored.url, this.#origin()) ? restored.url : 'about:blank'
      this.create(botId, { url, ...(restored?.tabId ? { tabId: restored.tabId } : {}), createdByBot: true })
    }
    for (const [token, id] of this.#tokens) if (id === botId) this.#tokens.delete(token)
    const token = randomBytes(32).toString('hex')
    this.#tokens.set(token, botId)
    return `ws://127.0.0.1:${this.#address.port}/devtools/browser/${token}`
  }

  /**
   * The app's card is up in the window (main.mjs askInWindow). The views are drawn above the
   * page, so they stay hidden until it goes, or they would cover the card.
   * @param {boolean} covered
   */
  cover(covered) {
    this.#covered = covered === true
    this.#syncVisibility()
  }

  /** The host window is hidden to the tray or minimized: hide and mute views without losing card cover state. */
  setWindowHidden(hidden) {
    this.#windowHidden = hidden === true
    this.#syncVisibility()
  }

  /** The machine suspended or locked: hide and mute views without disturbing window or card flags. */
  setSystemPaused(paused) {
    this.#systemPaused = paused === true
    this.#syncVisibility()
  }

  sync(botId) {
    return [...this.#views.values()].filter(entry => entry.botId === botId).map(entry => this.#state(entry))
  }

  /**
   * The window that owned the views is gone. The views that went with it are dropped; the
   * ones that are still alive wait for the window that comes next.
   */
  release() {
    this.#detachShield()
    this.#clearShieldCooldownTimer()
    this.#unbindFocusWindow()
    const survivingBots = new Set()
    for (const [tabId, entry] of [...this.#views]) {
      if (this.#liveContents(entry)) {
        entry.visibleNow = false
        entry.waitingSurvivor = true
        this.#waiting.add(tabId)
        survivingBots.add(entry.botId)
        continue
      }
      this.#detachDestroyedEntry(entry)
    }
    // Preserve active mutex locks for bots with surviving waiting views so window recreation
    // immediately re-mounts the transparent input shield on attach(window), while pruning locks
    // for dropped/dead views.
    for (const botId of [...this.#locked]) {
      if (!survivingBots.has(botId)) this.#locked.delete(botId)
    }
  }

  /** The views that waited for a window join it, so that the tabs go on. */
  attach(window) {
    if (window === undefined || window === null) return
    for (const [tabId, entry] of [...this.#views]) {
      if (!this.#waiting.has(tabId)) continue
      if (!this.#liveContents(entry)) {
        if (entry.waitingSurvivor) {
          this.#teardownEntry(entry, { closeContents: false, fromDestroyed: true })
        } else {
          this.#detachDestroyedEntry(entry)
        }
        continue
      }
      window.contentView.addChildView(entry.view)
      this.#waiting.delete(tabId)
      entry.waitingSurvivor = false
      this.#applyVisibility(entry)
    }
    this.#shieldZDirty = true
    this.#syncShield()
  }

  diagnosticViews(now = Date.now()) {
    const RECENT_ATTACH_MS = 10_000
    return [...this.#views.values()]
      .sort((a, b) => Number(b.sessions.size > 0) - Number(a.sessions.size > 0)
        || Number(b.lastAttachedAt > 0 && now - b.lastAttachedAt <= RECENT_ATTACH_MS) - Number(a.lastAttachedAt > 0 && now - a.lastAttachedAt <= RECENT_ATTACH_MS)
        || Number(b.visibleNow === true) - Number(a.visibleNow === true)
        || b.lastUsedSeq - a.lastUsedSeq)
      .map(entry => {
        let contents = null
        let url = ''
        let loading = entry.initialLoading === true
        try {
          contents = this.#liveContents(entry)
          url = redactDiagnosticUrl(this.#urlOf(entry))
          loading = (contents?.isLoading?.() ?? false) || entry.initialLoading === true
        } catch {
          contents = null
          url = redactDiagnosticUrl(entry.fallbackUrl || 'about:blank')
          loading = entry.initialLoading === true
        }
        const attached = entry.sessions.size > 0
        const recentlyAttached = !attached && entry.lastAttachedAt > 0 && now - entry.lastAttachedAt <= RECENT_ATTACH_MS
        return {
          botId: entry.botId,
          tabId: entry.tabId,
          url,
          lastUrl: redactDiagnosticUrl(entry.lastNavigatedUrl || ''),
          attached,
          recentlyAttached,
          visible: entry.visibleNow === true,
          loading,
          live: contents !== null,
          error: entry.error ? String(entry.error).replace(/\s+/gu, ' ').trim().slice(0, 120) : null,
        }
      })
  }

  hasFocusedView() {
    // A focused shield stands in for its locked Bot tab: menu reload/close actions
    // must carry fromBrowserView:true so the renderer's lock gate swallows them.
    if (this.#shieldAttached && this.#shieldVisible && this.#shieldView?.webContents?.isFocused?.() === true) {
      return true
    }
    for (const entry of this.#views.values()) {
      if (this.#isBotLocked(entry.botId)) continue
      const contents = this.#liveContents(entry)
      if (entry.visibleNow && contents?.isFocused?.()) {
        return true
      }
    }
    return false
  }

  hasVisibleViewAt(point) {
    return this.#findVisibleViewAt(point) !== null
  }

  /**
   * Routes a window-level back/forward command (Windows `app-command`) to the Bot browser
   * view under `point` or currently focused so side buttons navigate that webpage instead
   * of switching DS Bot conversations. Returns `true` when a Bot browser view owns the event.
   */
  navigateActiveView(direction, point = null) {
    if (direction !== 'back' && direction !== 'forward') return false
    const entry = this.#findVisibleViewAt(point) ?? this.#findFocusedView()
    if (!entry) {
      if (this.#shieldAttached && this.#shieldVisible && this.#shieldView?.webContents?.isFocused?.() === true) {
        return true
      }
      return false
    }
    if (this.#isBotLocked(entry.botId)) return true
    const contents = this.#liveContents(entry)
    if (!contents) return false
    if (direction === 'back' && contents.canGoBack()) contents.goBack()
    else if (direction === 'forward' && contents.canGoForward()) contents.goForward()
    return true
  }

  #findFocusedView() {
    for (const entry of this.#views.values()) {
      if (this.#isBotLocked(entry.botId)) continue
      const contents = this.#liveContents(entry)
      if (entry.visibleNow && contents?.isFocused?.()) {
        return entry
      }
    }
    return null
  }

  #findVisibleViewAt(point) {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return null
    for (const entry of this.#views.values()) {
      if (!entry.visibleNow || !this.#liveContents(entry)) continue
      // Bounds reflect the latest renderer `place()` report (in window DIPs).
      const b = entry.bounds
      if (!b) continue
      if (point.x >= b.x && point.x < b.x + b.width && point.y >= b.y && point.y < b.y + b.height) {
        return entry
      }
    }
    return null
  }

  dispose() {
    this.#disposed = true
    this.#clearShieldCooldownTimer()
    this.#detachShield()
    this.#unbindFocusWindow()
    this.#locked.clear()
    if (this.#shieldView) {
      try { this.#shieldView.webContents?.close?.({ waitForBeforeUnload: false }) } catch {}
      this.#shieldView = null
    }
    if (this.#idleTimer !== null) { clearInterval(this.#idleTimer); this.#idleTimer = null }
    if (this.#persistTimer !== null) { clearTimeout(this.#persistTimer); this.#persistTimer = null }
    this.#persistSync()
    for (const entry of this.#views.values()) {
      for (const { item } of entry.downloads.values()) { try { item.cancel?.() } catch {} }
      entry.downloads.clear()
      if (entry.consolePublishTimer !== null) {
        clearTimeout(entry.consolePublishTimer)
        entry.consolePublishTimer = null
      }
      entry.sessions.clear()
      entry.sessionMaps.clear()
      entry.previewEmulating = false
      entry.previewEmulationGen += 1
      entry.previewProcessGen += 1
      this.#releaseDebugger(entry)
      this.#liveContents(entry)?.close({ waitForBeforeUnload: false })
    }
    const allClients = new Set()
    for (const clients of this.#clients.values()) for (const client of clients) allClients.add(client)
    for (const clients of this.#drainingClients.values()) for (const client of clients) allClients.add(client)
    for (const client of allClients) {
      void client.end?.()
      try { client.socket.close() } catch {}
      try { client.socket.terminate?.() } catch {}
    }
    this.#views.clear()
    this.#dormant.clear()
    this.#waiting.clear()
    this.#tokens.clear()
    this.#clients.clear()
    this.#drainingClients.clear()
    this.#wss.close()
    this.#server.close()
  }

  setLocked(botId, locked) {
    if (this.#disposed || typeof botId !== 'string' || botId === '') return false
    if (locked === true) {
      if (this.#held.has(botId)) return false
      this.#locked.add(botId)
    } else {
      this.#locked.delete(botId)
    }
    this.#syncShield()
    return true
  }

  resetLocks({ clearHolds = false } = {}) {
    const hadLocks = this.#locked.size > 0
    const hadHolds = clearHolds && this.#held.size > 0
    if (!hadLocks && !hadHolds) return
    this.#locked.clear()
    if (clearHolds) this.#held.clear()
    this.#syncShield()
  }

  async hold(botId, held) {
    if (!held) {
      this.#held.delete(botId)
      this.#syncShield()
      return true
    }
    this.#held.add(botId)
    this.#locked.delete(botId)
    this.#syncShield()
    for (const [token, id] of this.#tokens) if (id === botId) this.#tokens.delete(token)
    const clients = [...(this.#clients.get(botId) ?? [])]
    const endings = []
    for (const client of clients) endings.push(client.end?.({ detachNative: true }))
    await Promise.all(endings)
    for (const client of clients) {
      try { client.socket.close() } catch {}
      try { client.socket.terminate?.() } catch {}
      this.#dropDrainingClient(botId, client)
    }
    return true
  }

  #dropDrainingClient(botId, clientState) {
    const draining = this.#drainingClients.get(botId)
    if (draining === undefined) return
    draining.delete(clientState)
    if (draining.size === 0) this.#drainingClients.delete(botId)
  }

  #touch(entry) {
    entry.lastUsedAt = Date.now()
    entry.lastUsedSeq = ++this.#useSeq
  }

  #botTabCount(botId) {
    let count = 0
    for (const entry of this.#views.values()) if (entry.botId === botId) count += 1
    for (const entry of this.#dormant.values()) if (entry.botId === botId) count += 1
    return count
  }

  #isVisible(entry) {
    return entry.shown === true && !this.#covered && !this.#windowHidden && !this.#systemPaused
  }

  #isBotLocked(botId) {
    return this.#locked.has(botId) && !this.#held.has(botId)
  }

  #ensureShield() {
    if (this.#shieldView && !this.#shieldView.webContents?.isDestroyed?.()) return this.#shieldView
    if (this.#shieldView) this.#detachShield()
    const view = new this.#WebContentsView({
      webPreferences: {
        nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
        contextIsolation: true, sandbox: true, webSecurity: true, allowRunningInsecureContent: false,
        webviewTag: false, plugins: false, navigateOnDragDrop: false, disableDialogs: true, devTools: false,
      },
    })
    view.setBackgroundColor?.('#00000000')
    view.setBounds(rectOf(null))
    view.setVisible(false)
    const contents = view.webContents
    contents.setAudioMuted?.(true)
    contents.setWindowOpenHandler?.(() => ({ action: 'deny' }))
    contents.on?.('will-navigate', event => event.preventDefault?.())
    contents.on?.('context-menu', event => event.preventDefault?.())
    contents.on?.('render-process-gone', () => {
      if (this.#shieldView !== view || this.#disposed) return
      const now = Date.now()
      if (now - this.#shieldLastCrashAt > this.#shieldCrashWindowMs) {
        this.#shieldCrashCount = 0
      }
      this.#shieldLastCrashAt = now
      this.#shieldCrashCount += 1
      this.#detachShield()
      try { contents.close?.({ waitForBeforeUnload: false }) } catch {}
      if (this.#shieldView === view) this.#shieldView = null
      // Bounded crash-retry circuit breaker to avoid infinite recreate loops on GPU/OOM crashes.
      if (this.#shieldCrashCount <= SHIELD_MAX_CRASHES) {
        this.#syncShield()
      } else {
        this.#shieldDisabledUntil = now + this.#shieldCrashWindowMs
        this.#clearShieldCooldownTimer()
        this.#shieldCooldownTimer = setTimeout(() => {
          this.#shieldCooldownTimer = null
          if (this.#disposed) return
          // Reset cooldown state explicitly so 1ms libuv timer jitter never skips recovery.
          this.#shieldDisabledUntil = 0
          this.#shieldCrashCount = 0
          this.#syncShield()
        }, this.#shieldCrashWindowMs)
        this.#shieldCooldownTimer.unref?.()
      }
    })
    contents.on?.('before-input-event', (event, input) => {
      if ((input?.type === 'keyDown' || input?.type === 'rawKeyDown')
        && (input.key === 'Tab' || input.code === 'Tab')
        && !input.control && !input.meta && !input.alt) {
        event.preventDefault?.()
        this.#returnFocusToWindow()
        return
      }
      if (this.#onInputShortcut(input) === true) {
        event.preventDefault?.()
        return
      }
      event.preventDefault?.()
    })
    try { Promise.resolve(contents.loadURL(SHIELD_URL)).catch(() => {}) } catch {}
    this.#shieldView = view
    this.#shieldAttached = false
    this.#shieldVisible = false
    this.#shieldBounds = null
    return view
  }

  #clearShieldCooldownTimer() {
    if (this.#shieldCooldownTimer !== null) {
      clearTimeout(this.#shieldCooldownTimer)
      this.#shieldCooldownTimer = null
    }
  }

  #detachShield() {
    const hadFocus = (this.#shieldAttached || this.#shieldVisible) && this.#shieldView?.webContents?.isFocused?.() === true
    if (this.#shieldView && this.#shieldWindow) {
      try { this.#shieldWindow.contentView?.removeChildView(this.#shieldView) } catch {}
    }
    try { this.#shieldView?.setVisible(false) } catch {}
    this.#shieldAttached = false
    this.#shieldWindow = null
    this.#shieldTabId = null
    this.#shieldBounds = null
    this.#shieldVisible = false
    if (hadFocus) this.#returnFocusToWindow()
  }

  #unbindFocusWindow() {
    if (!this.#focusWindow) return
    try { this.#focusWindow.off?.('focus', this.#onWindowFocus) } catch {}
    try { this.#focusWindow.removeListener?.('focus', this.#onWindowFocus) } catch {}
    this.#focusWindow = null
  }

  #focusShield() {
    if (!this.#shieldAttached || !this.#shieldVisible) return
    const contents = this.#shieldView?.webContents
    if (!contents || contents.isDestroyed()) return
    const win = this.#shieldWindow
    if (typeof win?.isFocused === 'function' && !win.isFocused()) return
    try { contents.focus?.() } catch {}
  }

  #focusShieldIfNeeded() {
    if (!this.#shieldAttached || !this.#shieldVisible) return
    const entry = this.#shieldTabId !== null ? this.#views.get(this.#shieldTabId) : null
    if (this.#liveContents(entry)?.isFocused?.() !== true) return
    this.#focusShield()
  }

  #syncShield() {
    let target = null
    const win = this.#disposed ? null : this.#window()
    if (win && !win.isDestroyed?.() && win.contentView && this.#locked.size > 0) {
      for (const entry of this.#views.values()) {
        if (entry.shown !== true || !entry.visibleNow || !this.#isBotLocked(entry.botId)) continue
        if (!this.#liveContents(entry)) continue
        if (target === null || entry.lastUsedSeq > target.lastUsedSeq) target = entry
      }
    }
    if (!win || !target) {
      if (this.#shieldAttached || this.#shieldVisible) this.#detachShield()
      if (this.#locked.size === 0) {
        this.#unbindFocusWindow()
        this.#clearShieldCooldownTimer()
        this.#shieldCrashCount = 0
        this.#shieldDisabledUntil = 0
      }
      return
    }
    const now = Date.now()
    if (this.#shieldDisabledUntil > 0) {
      if (now < this.#shieldDisabledUntil) {
        if (this.#shieldAttached || this.#shieldVisible) this.#detachShield()
        return
      }
      this.#clearShieldCooldownTimer()
      this.#shieldDisabledUntil = 0
      this.#shieldCrashCount = 0
    }
    if (this.#focusWindow !== win) {
      this.#unbindFocusWindow()
      this.#focusWindow = win
      try { win.on?.('focus', this.#onWindowFocus) } catch {}
    }
    const view = this.#ensureShield()
    if (!this.#shieldAttached || this.#shieldWindow !== win || this.#shieldTabId !== target.tabId || this.#shieldZDirty) {
      if (this.#shieldAttached && this.#shieldWindow && this.#shieldWindow !== win) {
        try { this.#shieldWindow.contentView?.removeChildView(view) } catch {}
      }
      try { win.contentView.removeChildView(view) } catch {}
      win.contentView.addChildView(view)
      this.#shieldAttached = true
      this.#shieldWindow = win
      this.#shieldTabId = target.tabId
      this.#shieldZDirty = false
    }
    const bounds = target.bounds
    const prev = this.#shieldBounds
    if (!prev || prev.x !== bounds.x || prev.y !== bounds.y || prev.width !== bounds.width || prev.height !== bounds.height) {
      view.setBounds({ ...bounds })
      this.#shieldBounds = { ...bounds }
    }
    if (!this.#shieldVisible) {
      view.setVisible(true)
      this.#shieldVisible = true
    }
    if (this.#liveContents(target)?.isFocused?.()) this.#focusShield()
  }

  #returnFocusToWindow() {
    if (this.#windowHidden || this.#systemPaused) return
    const win = this.#window()
    const main = win?.webContents
    if (!main || main.isDestroyed?.()) return
    if (win.isVisible?.() === false || win.isMinimized?.() === true) return
    if (typeof win.isFocused === 'function' && !win.isFocused()) return
    main.focus?.()
  }

  #applyVisibility(entry) {
    const contents = this.#liveContents(entry)
    if (!contents) return
    const visibleNow = this.#isVisible(entry)
    const wasVisible = entry.visibleNow === true
    const wasFocused = typeof contents.isFocused === 'function' ? contents.isFocused() : wasVisible
    entry.visibleNow = visibleNow
    entry.view.setVisible(visibleNow)
    contents.setAudioMuted?.(!visibleNow)
    // Never throttle timers/rAF on tabs currently driven by Bot CDP automation.
    const shouldThrottle = !visibleNow && entry.sessions.size === 0 && entry.busy === 0
    contents.setBackgroundThrottling?.(shouldThrottle)
    if (wasVisible && !visibleNow && wasFocused) this.#returnFocusToWindow()
  }

  #syncVisibility() {
    for (const entry of this.#views.values()) this.#applyVisibility(entry)
    this.#syncShield()
  }

  #evictable(entry) {
    // Never evict the actively shown tab or either side of a live same-Bot window.opener link.
    if (entry.shown === true || entry.busy !== 0 || entry.sessions.size !== 0 || entry.downloads.size !== 0) return false
    if (entry.cdpOpenerId && entry.canAccessOpener !== false) {
      const opener = this.#views.get(entry.cdpOpenerId)
      if (opener && opener.botId === entry.botId && this.#liveContents(opener)) return false
    }
    for (const other of this.#views.values()) {
      if (other.botId === entry.botId && other.cdpOpenerId === entry.tabId && other.canAccessOpener !== false && this.#liveContents(other)) return false
    }
    return true
  }

  #evictEntry(entry) {
    if (!this.#views.has(entry.tabId) || !this.#evictable(entry)) return
    const destroyed = this.#liveContents(entry) === null
    const state = destroyed
      ? {
        botId: entry.botId, tabId: entry.tabId, createdByBot: entry.createdByBot,
        url: this.#saved[entry.botId]?.tabs?.find(tab => tab.tabId === entry.tabId)?.url ?? entry.fallbackUrl ?? 'about:blank',
        title: this.#saved[entry.botId]?.tabs?.find(tab => tab.tabId === entry.tabId)?.title ?? entry.fallbackTitle ?? '',
        loading: false, canGoBack: false, canGoForward: false,
        favicon: entry.favicon ?? null, error: entry.error ?? null, live: false, botAttached: false,
        consoleErrors: [], previewAppearance: entry.previewAppearance, previewZoom: entry.previewZoom,
      }
      : this.#state(entry)
    if (!destroyed) this.#remember(entry)
    for (const client of this.#clients.get(entry.botId) ?? []) {
      if (client.discover) this.#send(client.socket, { method: 'Target.targetDestroyed', params: { targetId: entry.tabId } })
    }
    this.#dormant.set(entry.tabId, {
      botId: entry.botId, tabId: entry.tabId, url: state.url, title: state.title,
      createdByBot: entry.createdByBot, favicon: state.favicon,
      openerId: entry.openerId, cdpOpenerId: null, canAccessOpener: false,
      previewAppearance: entry.previewAppearance, previewZoom: entry.previewZoom,
    })
    if (entry.consolePublishTimer !== null) {
      clearTimeout(entry.consolePublishTimer)
      entry.consolePublishTimer = null
    }
    this.#views.delete(entry.tabId)
    this.#waiting.delete(entry.tabId)
    this.#clearChildOpeners(entry.botId, entry.tabId)
    try { this.#window()?.contentView.removeChildView(entry.view) } catch {}
    this.#syncShield()
    entry.blankCheckGen += 1
    entry.previewEmulating = false
    entry.previewEmulationGen += 1
    entry.previewProcessGen += 1
    this.#releaseDebugger(entry)
    if (!destroyed) this.#liveContents(entry)?.close({ waitForBeforeUnload: false })
  }

  #evictOverflow(keepTabId) {
    if (!Number.isFinite(this.#maxLiveViews) || this.#maxLiveViews <= 0) return
    while (this.#views.size > this.#maxLiveViews) {
      let oldest = null
      for (const entry of this.#views.values()) {
        if (entry.tabId === keepTabId || !this.#evictable(entry)) continue
        if (oldest === null || entry.lastUsedAt < oldest.lastUsedAt
          || (entry.lastUsedAt === oldest.lastUsedAt && entry.lastUsedSeq < oldest.lastUsedSeq)) {
          oldest = entry
        }
      }
      if (oldest === null) break
      this.#evictEntry(oldest)
    }
  }

  #evictIdle() {
    if (this.#disposed || !Number.isFinite(this.#idleMs) || this.#idleMs <= 0) return
    const cutoff = Date.now() - this.#idleMs
    for (const entry of [...this.#views.values()]) {
      if (this.#evictable(entry) && entry.lastUsedAt <= cutoff) this.#evictEntry(entry)
    }
  }

  #owned(botId, tabId) {
    const entry = this.#views.get(tabId)
    if (!entry || entry.botId !== botId) throw new Error('Browser tab does not belong to this Bot')
    return entry
  }

  #liveContents(entry) {
    const contents = entry?.view?.webContents
    return contents && !contents.isDestroyed() ? contents : null
  }

  #urlOf(entry) {
    const current = this.#liveContents(entry)?.getURL()
    return current || entry.fallbackUrl || 'about:blank'
  }

  #titleOf(entry) {
    const current = this.#liveContents(entry)?.getTitle()
    return current || entry.fallbackTitle || ''
  }

  #state(entry) {
    const contents = this.#liveContents(entry)
    return {
      botId: entry.botId, tabId: entry.tabId, createdByBot: entry.createdByBot,
      url: this.#urlOf(entry), title: this.#titleOf(entry), loading: (contents?.isLoading() ?? false) || entry.initialLoading === true,
      canGoBack: contents?.canGoBack() ?? false, canGoForward: contents?.canGoForward() ?? false,
      favicon: entry.favicon ?? null, error: entry.error ?? null, live: contents !== null,
      blankHasContent: entry.blankHasContent === true || Boolean(entry.cdpOpenerId),
      botAttached: entry.sessions.size > 0,
      consoleErrors: entry.consoleErrors.map(item => ({ ...item })),
      previewAppearance: entry.previewAppearance,
      previewZoom: entry.previewZoom,
    }
  }

  #publish(entry) {
    if (this.#views.get(entry.tabId) !== entry || !this.#liveContents(entry)) return
    if (this.#remember(entry)) this.#persist()
    const targetInfo = this.#targetInfo(entry)
    if (entry.lastPublishedTargetUrl !== targetInfo.url || entry.lastPublishedTargetTitle !== targetInfo.title) {
      entry.lastPublishedTargetUrl = targetInfo.url
      entry.lastPublishedTargetTitle = targetInfo.title
      for (const client of this.#clients.get(entry.botId) ?? []) {
        if (client.discover || client.autoAttach || entry.sessions.has(client.socket)) {
          this.#send(client.socket, { method: 'Target.targetInfoChanged', params: { targetInfo } })
        }
      }
    }
    this.#onChange({ type: 'changed', ...this.#state(entry) })
  }

  #publishTransient(entry) {
    if (this.#views.get(entry.tabId) !== entry || !this.#liveContents(entry)) return
    this.#onChange({ type: 'changed', ...this.#state(entry) })
  }

  // An about:blank popup written by document.write()/javascript: keeps URL about:blank;
  // once its DOM or title is non-empty the UI must not hide it behind the blank landing card.
  #checkBlankContent(entry) {
    const contents = this.#liveContents(entry)
    if (!contents || this.#views.get(entry.tabId) !== entry) return
    const url = this.#urlOf(entry)
    if (url !== 'about:blank' && !url.startsWith('about:blank#')) {
      entry.blankCheckGen += 1
      if (entry.blankHasContent) {
        entry.blankHasContent = false
        this.#publish(entry)
      }
      return
    }
    if (typeof contents.executeJavaScript !== 'function') return
    const gen = ++entry.blankCheckGen
    Promise.resolve()
      .then(() => (this.#views.get(entry.tabId) === entry && this.#liveContents(entry) === contents && entry.blankCheckGen === gen
        ? contents.executeJavaScript('Boolean(document.title && document.title.trim()) || Boolean(document.body && (document.body.childElementCount > 0 || (document.body.textContent && document.body.textContent.trim())))')
        : false))
      .then((hasContent) => {
        if (gen !== entry.blankCheckGen || this.#views.get(entry.tabId) !== entry || this.#liveContents(entry) !== contents) return
        const next = hasContent === true
        if (next !== entry.blankHasContent) {
          entry.blankHasContent = next
          this.#publish(entry)
        }
      }, () => {})
  }

  #scheduleConsolePublish(entry) {
    if (this.#views.get(entry.tabId) !== entry || !this.#liveContents(entry)) return
    if (entry.consolePublishTimer !== null) return
    entry.consolePublishTimer = setTimeout(() => {
      entry.consolePublishTimer = null
      this.#publishTransient(entry)
    }, CONSOLE_PUBLISH_DEBOUNCE_MS)
    entry.consolePublishTimer.unref?.()
  }

  #remember(entry) {
    const previous = this.#saved[entry.botId] ?? { tabs: [], active: null }
    const url = this.#urlOf(entry)
    const title = this.#titleOf(entry)
    const nextActive = this.#active.get(entry.botId) ?? previous.active ?? entry.tabId
    const existing = previous.tabs.find(tab => tab.tabId === entry.tabId)
    if (existing && existing.url === url && existing.title === title && previous.active === nextActive && previous.tabs.at(-1) === existing) {
      return false
    }
    const tabs = previous.tabs.filter(tab => tab.tabId !== entry.tabId)
    tabs.push({ tabId: entry.tabId, url, title })
    this.#saved[entry.botId] = { tabs, active: nextActive }
    return true
  }

  #dropSaved(botId, tabId) {
    const previous = this.#saved[botId]
    if (!previous) return
    const tabs = previous.tabs.filter(tab => tab.tabId !== tabId)
    const wasActive = this.#active.get(botId) === tabId
    const active = wasActive ? tabs.at(-1)?.tabId ?? null : previous.active
    if (tabs.length === 0) {
      delete this.#saved[botId]
      this.#active.delete(botId)
    } else {
      if (wasActive) this.#active.set(botId, active)
      this.#saved[botId] = { tabs, active }
    }
    this.#persist()
  }

  #serializeState() {
    return JSON.stringify({ version: 1, bots: this.#saved })
  }

  #persist() {
    if (this.#statePath === undefined || this.#disposed) return
    if (this.#persistTimer !== null) return
    this.#persistTimer = setTimeout(() => {
      this.#persistTimer = null
      this.#enqueuePersist()
    }, this.#persistDebounceMs)
    this.#persistTimer.unref?.()
  }

  #enqueuePersist() {
    if (this.#statePath === undefined || this.#disposed) return
    const snapshot = this.#serializeState()
    if (snapshot === this.#lastPersistedJson) return
    this.#persistChain = this.#persistChain.then(async () => {
      if (this.#disposed || this.#statePath === undefined) return
      const gen = this.#persistGen
      const latest = this.#serializeState()
      if (latest === this.#lastPersistedJson) return
      const temporary = `${this.#statePath}.${process.pid}.${randomUUID()}.tmp`
      try {
        await mkdir(dirname(this.#statePath), { recursive: true })
        await writeFile(temporary, latest)
        if (this.#disposed || gen !== this.#persistGen) {
          await rm(temporary, { force: true }).catch(() => {})
          return
        }
        await rename(temporary, this.#statePath)
        this.#lastPersistedJson = latest
      } catch {
        await rm(temporary, { force: true }).catch(() => {})
      }
    })
  }

  #persistSync() {
    this.#persistGen += 1
    if (this.#persistTimer !== null) {
      clearTimeout(this.#persistTimer)
      this.#persistTimer = null
    }
    if (this.#statePath === undefined) return
    const latest = this.#serializeState()
    if (latest === this.#lastPersistedJson) return
    const temporary = `${this.#statePath}.${process.pid}.${randomUUID()}.tmp`
    try {
      mkdirSync(dirname(this.#statePath), { recursive: true })
      writeFileSync(temporary, latest)
      renameSync(temporary, this.#statePath)
      this.#lastPersistedJson = latest
    } catch {
      try { unlinkSync(temporary) } catch {}
    }
  }

  #rememberDetachedChildSession(entry, id) {
    if (!id) return
    entry.detachedChildSessions.add(id)
    if (entry.detachedChildSessions.size > 256) {
      const drop = entry.detachedChildSessions.size - 128
      let count = 0
      for (const staleId of entry.detachedChildSessions) {
        entry.detachedChildSessions.delete(staleId)
        if (++count >= drop) break
      }
    }
  }

  #ensureDebugger(entry) {
    const contents = this.#liveContents(entry)
    if (!contents) return
    const debuggerApi = contents.debugger
    if (!entry.debuggerWired) {
      entry.debuggerWired = true
      debuggerApi.on('message', (_event, method, params, childSessionId) => {
        if (method === 'Target.attachedToTarget' && params?.sessionId) {
          const alreadyDetached = entry.detachedChildSessions.has(params.sessionId)
            || Boolean(childSessionId && entry.detachedChildSessions.has(childSessionId))
          if (alreadyDetached) {
            this.#rememberDetachedChildSession(entry, params.sessionId)
            return
          }
          if (entry.sessions.size === 0) return
          const parentNativeId = childSessionId && childSessionId !== params.sessionId ? childSessionId : undefined
          for (const [socket, sessionMap] of entry.sessionMaps) {
            if (params.sessionId !== entry.sessions.get(socket)) {
              sessionMap.set(params.sessionId, { entry, nativeId: params.sessionId, parentNativeId })
            }
          }
        } else if (method === 'Target.detachedFromTarget' && params?.sessionId) {
          this.#rememberDetachedChildSession(entry, params.sessionId)
          if (entry.sessions.size === 0) return
          const removed = new Set([params.sessionId])
          let changed = true
          while (changed) {
            changed = false
            for (const sessionMap of entry.sessionMaps.values()) {
              for (const [id, route] of sessionMap) {
                if (removed.has(id) || (route.parentNativeId && removed.has(route.parentNativeId))) {
                  sessionMap.delete(id)
                  removed.add(id)
                  this.#rememberDetachedChildSession(entry, id)
                  changed = true
                }
              }
            }
          }
        } else if (entry.sessions.size === 0) {
          return
        }
        const isChildSession = Boolean(childSessionId)
        this.#sendToSessions(
          entry,
          { method, params: this.#framePayload(entry, method, params, { isChildSession }) },
          childSessionId,
          { registerSession: method !== 'Target.detachedFromTarget' },
        )
      })
      debuggerApi.on('detach', () => {
        entry.debuggerAttached = false
        entry.previewEmulating = false
        entry.mainFrameId = undefined
        entry.detachedChildSessions.clear()
      })
    }
    const attached = typeof debuggerApi.isAttached === 'function' ? debuggerApi.isAttached() : entry.debuggerAttached
    if (!attached) {
      debuggerApi.attach('1.3')
    }
    entry.debuggerAttached = true
  }

  #applyPreviewEmulation(entry, requestedMode, { internal = false } = {}) {
    const gen = ++entry.previewEmulationGen
    const procGen = entry.previewProcessGen
    const run = async () => {
      if (gen !== entry.previewEmulationGen || procGen !== entry.previewProcessGen) return
      if (this.#views.get(entry.tabId) !== entry) return
      const mode = internal ? entry.desiredPreviewAppearance : requestedMode
      const contents = this.#liveContents(entry)
      if (typeof contents?.debugger?.sendCommand !== 'function') {
        entry.previewEmulating = false
        entry.previewAppearance = 'system'
        return
      }
      if (mode === 'light' || mode === 'dark') {
        const prevEmulating = entry.previewEmulating
        const prevAppearance = entry.previewAppearance
        try {
          this.#ensureDebugger(entry)
          await contents.debugger.sendCommand('Emulation.setEmulatedMedia', {
            features: [{ name: 'prefers-color-scheme', value: mode }],
          })
          if (procGen !== entry.previewProcessGen || this.#views.get(entry.tabId) !== entry || (!entry.debuggerAttached && contents.debugger.isAttached?.() !== true)) return
          entry.previewEmulating = true
          entry.previewAppearance = mode
          if (internal && gen === entry.previewEmulationGen && prevAppearance !== mode) {
            this.#publishTransient(entry)
          }
        } catch {
          if (procGen !== entry.previewProcessGen || this.#views.get(entry.tabId) !== entry) return
          const stillAttached = entry.debuggerAttached || contents.debugger.isAttached?.() === true
          if (entry.sessions.size > 0 && prevEmulating && stillAttached) {
            entry.previewEmulating = true
            entry.previewAppearance = prevAppearance
          } else {
            entry.previewEmulating = false
            entry.previewAppearance = 'system'
            if (gen === entry.previewEmulationGen) entry.desiredPreviewAppearance = 'system'
            this.#releaseDebugger(entry)
          }
          if (gen === entry.previewEmulationGen) this.#publishTransient(entry)
        }
        return
      }
      const prevAppearance = entry.previewAppearance
      const wasEmulating = entry.previewEmulating
      if (wasEmulating && (entry.debuggerAttached || contents.debugger.isAttached?.() === true)) {
        let cleared = true
        try {
          await contents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] })
        } catch {
          cleared = false
        }
        if (procGen !== entry.previewProcessGen || this.#views.get(entry.tabId) !== entry) return
        if (!cleared && entry.sessions.size > 0) {
          // Bot still owns the CDP session so we cannot detach; keep the real emulated state.
          entry.previewEmulating = true
          entry.previewAppearance = prevAppearance
          if (gen === entry.previewEmulationGen) this.#publishTransient(entry)
          return
        }
        entry.previewEmulating = false
        entry.previewAppearance = 'system'
        this.#releaseDebugger(entry)
        return
      }
      entry.previewEmulating = false
      entry.previewAppearance = 'system'
    }
    const next = entry.previewEmulationQueue.then(run, run)
    entry.previewEmulationQueue = next.catch(() => {})
    return next
  }

  #releaseDebugger(entry, { resetForPreview = false } = {}) {
    if (entry.sessions.size > 0) return
    if (!resetForPreview && entry.previewEmulating) return
    const contents = this.#liveContents(entry)
    if (!contents) {
      entry.debuggerAttached = false
      entry.previewEmulating = false
      entry.mainFrameId = undefined
      entry.detachedChildSessions.clear()
      return
    }
    if (entry.pendingNativeDetaches > 0) return
    const debuggerApi = contents.debugger
    const restorePreview = resetForPreview && entry.desiredPreviewAppearance !== 'system'
    if (entry.debuggerAttached || debuggerApi?.isAttached?.() === true) {
      try { debuggerApi?.detach?.() } catch {}
    }
    entry.debuggerAttached = false
    entry.previewEmulating = false
    entry.mainFrameId = undefined
    entry.detachedChildSessions.clear()
    if (restorePreview && this.#views.get(entry.tabId) === entry && !contents.isDestroyed()) {
      void this.#applyPreviewEmulation(entry, entry.desiredPreviewAppearance, { internal: true }).catch(() => {})
    }
  }

  #frameId(entry, frameId) {
    return frameId === entry.mainFrameId ? entry.tabId : frameId
  }

  #framePayload(entry, method, payload, { isChildSession = false } = {}) {
    if (!payload || typeof payload !== 'object') return payload
    if (!isChildSession) {
      if (method === 'Page.getFrameTree' && payload.frameTree?.frame && !payload.frameTree.frame.parentId) {
        entry.mainFrameId = payload.frameTree.frame.id
      }
      if (method === 'Page.frameNavigated' && payload.frame && !payload.frame.parentId) entry.mainFrameId = payload.frame.id
      if (method === 'Page.frameAttached' && !payload.parentFrameId) entry.mainFrameId = payload.frameId
    }
    // Fast path: 99% of CDP payloads (screenshots, DOM trees, network bodies) carry
    // no frame references matching mainFrameId; skip expensive multi-MB structuredClone.
    const mainId = entry.mainFrameId
    if (mainId === undefined || mainId === entry.tabId) return payload
    if (method === 'Accessibility.getFullAXTree' && Array.isArray(payload.nodes)) {
      if (!payload.nodes.some(node => node?.frameId === mainId)) return payload
      return {
        ...payload,
        nodes: payload.nodes.map(node => (node?.frameId === mainId ? { ...node, frameId: entry.tabId } : node)),
      }
    }
    const hasFrameTree = method === 'Page.getFrameTree' && Boolean(payload.frameTree?.frame)
    const hasFrameObj = Boolean(payload.frame)
    const hasDirectMatch = payload.frameId === mainId
      || payload.parentFrameId === mainId
      || payload.context?.auxData?.frameId === mainId
      || payload.targetInfo?.parentFrameId === mainId
    if (!hasFrameTree && !hasFrameObj && !hasDirectMatch) return payload
    const value = structuredClone(payload)
    const mapFrame = frame => {
      if (!frame) return
      if (frame.id !== undefined) frame.id = this.#frameId(entry, frame.id)
      if (frame.parentId !== undefined) frame.parentId = this.#frameId(entry, frame.parentId)
    }
    const mapFrameTree = node => {
      if (!node) return
      mapFrame(node.frame)
      for (const child of node.childFrames ?? []) mapFrameTree(child)
    }
    if (hasFrameTree) mapFrameTree(value.frameTree)
    if (value.frameId !== undefined) value.frameId = this.#frameId(entry, value.frameId)
    if (value.parentFrameId !== undefined) value.parentFrameId = this.#frameId(entry, value.parentFrameId)
    if (value.frame) mapFrame(value.frame)
    if (value.context?.auxData?.frameId !== undefined) value.context.auxData.frameId = this.#frameId(entry, value.context.auxData.frameId)
    if (value.targetInfo?.parentFrameId !== undefined) value.targetInfo.parentFrameId = this.#frameId(entry, value.targetInfo.parentFrameId)
    return value
  }

  #sendToSessions(entry, message, childSessionId, { registerSession = true } = {}) {
    for (const [socket, rootSessionId] of entry.sessions) {
      if (registerSession && childSessionId && childSessionId !== rootSessionId && !entry.detachedChildSessions.has(childSessionId)) {
        const sessionMap = entry.sessionMaps.get(socket)
        if (sessionMap && !sessionMap.has(childSessionId)) {
          sessionMap.set(childSessionId, { entry, nativeId: childSessionId })
        }
      }
      this.#send(socket, { ...message, sessionId: childSessionId || rootSessionId })
    }
  }

  #broadcast(botId, message) {
    for (const client of this.#clients.get(botId) ?? []) this.#send(client.socket, message)
  }

  #send(socket, message) {
    if (socket.readyState === 1) socket.send(JSON.stringify(message))
  }

  #connect(socket, botId) {
    const sessions = new Map()
    const clientState = { socket, botId, autoAttach: false, discover: false, attach: undefined, sessions, closed: false, end: undefined }
    const clients = this.#clients.get(botId) ?? new Set()
    clients.add(clientState)
    this.#clients.set(botId, clients)
    const targets = () => [...this.#views.values()].filter(entry => entry.botId === botId)
    const info = entry => this.#targetInfo(entry)
    const isActive = () => clientState.closed !== true && this.#disposed !== true && socket.readyState === 1
    const publishDetached = entry => {
      if (this.#views.get(entry.tabId) === entry && this.#liveContents(entry)) {
        this.#onChange({ type: 'changed', ...this.#state(entry) })
      }
    }
    const pending = []
    let draining = false
    let activeDrainSessionId = null
    const DRAIN_YIELD_MS = 250
    let pendingYieldTimer = null
    let wakeYield = null
    const clearPendingYield = () => {
      if (pendingYieldTimer !== null) {
        clearTimeout(pendingYieldTimer)
        pendingYieldTimer = null
      }
      wakeYield = null
    }
    const armPendingYield = () => {
      if (pendingYieldTimer !== null || !wakeYield) return
      if (!pending.some(it => it.sessionId !== activeDrainSessionId)) return
      pendingYieldTimer = setTimeout(() => {
        pendingYieldTimer = null
        const wake = wakeYield
        wakeYield = null
        wake?.()
      }, DRAIN_YIELD_MS)
      pendingYieldTimer.unref?.()
    }
    const sessionQueues = new Map()
    const inflightAborts = new Map()
    const abortSessionCommands = (sid, reason = 'CDP session closed') => {
      sessionQueues.delete(sid)
      const aborters = inflightAborts.get(sid)
      if (!aborters) return
      inflightAborts.delete(sid)
      const err = reason instanceof Error ? reason : new Error(String(reason))
      for (const fn of [...aborters]) {
        try { fn(err) } catch {}
      }
    }
    const abortEntrySessions = (entry, reason = 'Browser tab is closed') => {
      for (const [sessionId, route] of [...sessions]) {
        if (route.entry === entry) abortSessionCommands(sessionId, reason)
      }
      const rootSid = entry.sessions.get(socket)
      if (rootSid) abortSessionCommands(rootSid, reason)
    }
    clientState.abortEntrySessions = abortEntrySessions
    const dropEntrySessions = (entry, { releaseDebugger = true } = {}) => {
      const had = entry.sessions.delete(socket)
      if (had) entry.lastAttachedAt = Date.now()
      entry.sessionMaps.delete(socket)
      let removed = had
      for (const [sessionId, route] of [...sessions]) {
        if (route.entry === entry) {
          sessions.delete(sessionId)
          abortSessionCommands(sessionId, 'Browser tab is closed')
          removed = true
        }
      }
      if (removed && releaseDebugger) this.#releaseDebugger(entry, { resetForPreview: true })
      if (had) {
        this.#applyVisibility(entry)
        publishDetached(entry)
      }
    }
    const detachNativeRoute = async route => {
      route.entry.pendingNativeDetaches += 1
      let detachTimer
      try {
        const debuggerApi = this.#liveContents(route.entry)?.debugger
        if (debuggerApi) {
          const detachTimeoutMs = Math.min(2_000, this.#cdpCommandTimeoutMs)
          const detachCmd = Promise.resolve(
            debuggerApi.sendCommand('Target.detachFromTarget', { sessionId: route.nativeId }, route.parentNativeId),
          ).catch(() => {})
          await Promise.race([
            detachCmd,
            new Promise(resolve => {
              detachTimer = setTimeout(resolve, detachTimeoutMs)
              detachTimer.unref?.()
            }),
          ])
        }
      } catch {} finally {
        if (detachTimer) clearTimeout(detachTimer)
        route.entry.pendingNativeDetaches = Math.max(0, route.entry.pendingNativeDetaches - 1)
        this.#releaseDebugger(route.entry, { resetForPreview: true })
      }
    }
    const detachNativeSessions = routes => Promise.all(routes.map(route => detachNativeRoute(route))).then(() => {})
    let ending
    const end = ({ detachNative = false } = {}) => {
      if (ending) return ending
      clientState.closed = true
      clearPendingYield()
      pending.length = 0
      sessionQueues.clear()
      for (const sid of [...inflightAborts.keys()]) abortSessionCommands(sid, 'CDP socket closed')
      const nativeRoutes = new Map()
      const affected = new Set()
      for (const route of sessions.values()) {
        if (route?.entry) affected.add(route.entry)
        if (detachNative && route?.nativeId && !nativeRoutes.has(route.nativeId)) nativeRoutes.set(route.nativeId, route)
      }
      for (const entry of this.#views.values()) {
        if (entry.botId === botId && entry.sessions.has(socket)) affected.add(entry)
      }
      const affectedEntries = [...affected]
      const deferRelease = detachNative && nativeRoutes.size > 0
      if (deferRelease) {
        ending = detachNativeSessions([...nativeRoutes.values()]).finally(() => {
          for (const entry of affectedEntries) this.#releaseDebugger(entry, { resetForPreview: true })
        })
      } else {
        ending = Promise.resolve()
      }
      for (const entry of affectedEntries) dropEntrySessions(entry, { releaseDebugger: !deferRelease })
      sessions.clear()
      clients.delete(clientState)
      if (clients.size === 0 && this.#clients.get(botId) === clients) this.#clients.delete(botId)
      // Keep open sockets visible to concurrent forget()/dispose() while hold() awaits
      // native child detaches, so they can be closed immediately without waiting.
      if (socket.readyState !== 3) {
        const drainingSet = this.#drainingClients.get(botId) ?? new Set()
        drainingSet.add(clientState)
        this.#drainingClients.set(botId, drainingSet)
        socket.once('close', () => this.#dropDrainingClient(botId, clientState))
      }
      return ending
    }
    clientState.end = end
    const attach = entry => {
      if (!isActive() || entry === undefined || this.#views.get(entry.tabId) !== entry || !this.#liveContents(entry)) return undefined
      const existing = entry.sessions.get(socket)
      if (existing) return existing
      this.#touch(entry)
      this.#ensureDebugger(entry)
      const sessionId = randomUUID()
      sessions.set(sessionId, { entry, nativeId: undefined })
      entry.sessions.set(socket, sessionId)
      entry.lastAttachedAt = Date.now()
      entry.sessionMaps.set(socket, sessions)
      // Disable background throttling immediately while a CDP client controls this tab.
      this.#liveContents(entry)?.setBackgroundThrottling?.(false)
      this.#send(socket, { method: 'Target.attachedToTarget', params: { sessionId, targetInfo: info(entry), waitingForDebugger: false } })
      this.#onChange({ type: 'changed', ...this.#state(entry) })
      if (!isActive()) {
        dropEntrySessions(entry)
        return undefined
      }
      return sessionId
    }
    clientState.attach = attach
    const OUT_OF_BAND_METHODS = new Set([
      'Page.handleJavaScriptDialog',
      'Browser.cancelDownload',
      'Browser.setDownloadBehavior',
      'Page.setDownloadBehavior',
      'Runtime.runIfWaitingForDebugger',
      'Target.closeTarget',
      'Target.detachFromTarget',
      'Target.getTargets',
      'Target.getTargetInfo',
      'Target.activateTarget',
    ])
    const handleMessage = async raw => {
      if (!isActive()) return
      let request
      try { request = JSON.parse(raw.toString()) } catch { return }
      if (!request || typeof request !== 'object') return
      const { id, method, params = {}, sessionId } = request
      const reply = result => {
        if (!isActive()) return
        this.#send(socket, { id, result, ...(sessionId ? { sessionId } : {}) })
      }
      const fail = error => {
        if (!isActive()) return
        this.#send(socket, { id, error: { code: -32000, message: String(error?.message ?? error) }, ...(sessionId ? { sessionId } : {}) })
      }
      try {
        if (method === 'Browser.getVersion') { reply({ protocolVersion: '1.3', product: `Chrome/${process.versions.chrome}`, userAgent: `Mozilla/5.0 Chrome/${process.versions.chrome} Safari/537.36`, jsVersion: process.versions.v8 }); return }
        if (method === 'Browser.setDownloadBehavior') {
          const allowsDownloads = params.behavior === 'allow' || params.behavior === 'allowAndName'
          const downloadPath = allowsDownloads ? this.#allowedDownloadPath(botId, params.downloadPath) : undefined
          this.#downloadPaths.set(botId, downloadPath)
          for (const entry of targets()) entry.downloadPath = downloadPath
          reply({}); return
        }
        if (method === 'Browser.cancelDownload') {
          const download = targets().flatMap(entry => [...entry.downloads.entries()]).find(([guid]) => guid === params.guid)?.[1]
          if (download) await download.item.cancel()
          reply({}); return
        }
        if (method === 'Target.getBrowserContexts') { reply({ browserContextIds: [`bot:${botId}`] }); return }
        if (method === 'Target.getTargets') { reply({ targetInfos: targets().map(info) }); return }
        if (method === 'Target.setDiscoverTargets') {
          clientState.discover = params.discover === true
          if (clientState.discover) for (const entry of targets()) this.#send(socket, { method: 'Target.targetCreated', params: { targetInfo: info(entry) } })
          reply({}); return
        }
        if (!sessionId && method === 'Target.setAutoAttach') {
          clientState.autoAttach = params.autoAttach === true
          if (clientState.autoAttach) for (const entry of targets()) if (!entry.sessions.has(socket)) attach(entry)
          reply({}); return
        }
        if (!sessionId && method === 'Target.attachToTarget') {
          const entry = this.#owned(botId, params.targetId)
          const attached = attach(entry)
          if (attached === undefined) return
          this.#send(socket, { id, result: { sessionId: attached } })
          return
        }
        if (method === 'Target.createTarget') {
          if (this.#botTabCount(botId) >= this.#maxTabsPerBot) {
            throw new Error('Too many browser tabs')
          }
          const url = typeof params?.url === 'string' && params.url.trim() !== '' ? params.url.trim() : 'about:blank'
          if (url !== 'about:blank' && !allowedNavigation(url, this.#origin())) {
            throw new Error('This address is not allowed')
          }
          const entry = this.create(botId, { url, createdByBot: true })
          reply({ targetId: entry.tabId }); return
        }
        if (method === 'Target.closeTarget') { await this.close(botId, params.targetId); reply({ success: true }); return }
        if (method === 'Target.activateTarget') {
          const entry = this.#owned(botId, params.targetId)
          this.#touch(entry)
          reply({}); return
        }
        if (method === 'Target.detachFromTarget') {
          const route = sessions.get(params.sessionId)
          if (route) {
            if (route.nativeId) {
              const removed = new Set([route.nativeId])
              this.#rememberDetachedChildSession(route.entry, route.nativeId)
              const targetMaps = new Set([sessions, ...route.entry.sessionMaps.values()])
              let changed = true
              while (changed) {
                changed = false
                for (const sessionMap of targetMaps) {
                  for (const [id, candidate] of sessionMap) {
                    if (candidate.entry === route.entry && (removed.has(id) || (candidate.parentNativeId && removed.has(candidate.parentNativeId)))) {
                      sessionMap.delete(id)
                      removed.add(id)
                      this.#rememberDetachedChildSession(route.entry, id)
                      changed = true
                    }
                  }
                }
              }
              for (const id of removed) abortSessionCommands(id, 'Target session detached')
              await detachNativeRoute(route)
            } else {
              dropEntrySessions(route.entry)
            }
          }
          reply({}); return
        }
        if (method === 'Target.getTargetInfo') {
          const entry = params.targetId
            ? this.#owned(botId, params.targetId)
            : sessions.get(sessionId)?.entry ?? targets()[0]
          if (!entry || entry.botId !== botId) throw new Error('Unknown target')
          reply({ targetInfo: info(entry) }); return
        }
        if (method === 'Browser.close') { socket.close(); return }
        if (sessionId) {
          const route = sessions.get(sessionId)
          if (!route) throw new Error('Unknown target session')
          const contents = this.#liveContents(route.entry)
          if (!contents) throw new Error('Browser tab is closed')
          this.#touch(route.entry)
          this.#ensureDebugger(route.entry)
          const nativeParams = { ...params }
          if (!route.nativeId && route.entry.mainFrameId !== undefined && nativeParams.frameId === route.entry.tabId) {
            nativeParams.frameId = route.entry.mainFrameId
          }
          const result = await new Promise((resolve, reject) => {
            let settled = false
            const aborters = inflightAborts.get(sessionId) ?? new Set()
            const cleanup = () => {
              clearTimeout(timer)
              aborters.delete(onAbort)
              if (aborters.size === 0) inflightAborts.delete(sessionId)
            }
            const onAbort = (reason) => {
              if (settled) return
              settled = true
              cleanup()
              reject(reason instanceof Error ? reason : new Error(String(reason || 'CDP session closed')))
            }
            const timer = setTimeout(() => {
              onAbort(new Error(`CDP command ${method} timed out after ${this.#cdpCommandTimeoutMs}ms`))
            }, this.#cdpCommandTimeoutMs)
            timer.unref?.()
            aborters.add(onAbort)
            inflightAborts.set(sessionId, aborters)
            Promise.resolve(contents.debugger.sendCommand(method, nativeParams, route.nativeId)).then(
              val => { if (!settled) { settled = true; cleanup(); resolve(val) } },
              err => { if (!settled) { settled = true; cleanup(); reject(err) } },
            )
          })
          if (!isActive() || sessions.get(sessionId) !== route) return
          if (method === 'Target.attachToTarget'
            && typeof result?.sessionId === 'string'
            && result.sessionId
            && !route.entry.detachedChildSessions.has(result.sessionId)
            && result.sessionId !== route.entry.sessions.get(socket)
            && !sessions.has(result.sessionId)) {
            sessions.set(result.sessionId, {
              entry: route.entry,
              nativeId: result.sessionId,
              ...(route.nativeId ? { parentNativeId: route.nativeId } : {}),
            })
          }
          reply(this.#framePayload(route.entry, method, result, { isChildSession: Boolean(route.nativeId) }))
          return
        }
        if (['Browser.getBrowserCommandLine', 'Browser.getWindowForTarget', 'Target.setDiscoverTargets'].includes(method)) { reply({}); return }
        throw new Error(`Unsupported CDP method: ${method}`)
      } catch (error) { fail(error) }
    }
    // Preserve strict FIFO ordering for regular browser/root commands (so socket close, user hold,
    // forget, and dispose cleanly drop queued attaches/creates behind an in-flight command).
    // For attached child sessions (OOPIF/worker), dispatch pipelined commands immediately in
    // synchronous socket-arrival order without awaiting the previous reply: handleMessage calls
    // contents.debugger.sendCommand synchronously before its first await, so child setup commands
    // (Page.enable, DOM.enable, Network.enable, Target.setAutoAttach, Runtime.runIfWaitingForDebugger)
    // reach Chromium's DevTools pipe strictly in FIFO order while never deadlocking paused targets
    // behind renderer-side enable replies or stalled parent-tab commands.
    const adoptInflightIntoSessionQueue = (sid, inflightPromise) => {
      let q = sessionQueues.get(sid)
      if (!q) {
        q = { items: [], draining: true, donePromise: null }
        sessionQueues.set(sid, q)
      }
      const prevDone = q.donePromise
      q.draining = true
      q.donePromise = (async () => {
        try {
          if (prevDone) await prevDone.catch(() => {})
          await inflightPromise.catch(() => {})
          while (q.items.length > 0 && isActive() && sessions.has(sid)) {
            const nextRaw = q.items.shift()
            try { await handleMessage(nextRaw) } catch {}
          }
        } finally {
          q.draining = false
          q.donePromise = null
          if (q.items.length === 0 && sessionQueues.get(sid) === q) sessionQueues.delete(sid)
        }
      })()
    }
    const drain = async () => {
      if (draining) return
      draining = true
      try {
        while (pending.length > 0 && isActive()) {
          const item = pending.shift()
          if (item.deadlineAt !== null && Date.now() > item.deadlineAt) {
            if (item.id !== undefined) {
              this.#send(socket, {
                id: item.id,
                error: { code: -32000, message: `CDP command ${item.method} expired while queued` },
              })
            }
            continue
          }
          if (item.sessionId && sessionQueues.has(item.sessionId)) {
            enqueueSession(item.sessionId, item.raw)
            continue
          }
          activeDrainSessionId = item.sessionId
          const op = handleMessage(item.raw).catch(() => {})
          if (item.sessionId !== null) {
            let yielded = false
            const outcome = await new Promise((resolve) => {
              let settled = false
              const finish = (val) => {
                if (settled) return
                settled = true
                clearPendingYield()
                resolve(val)
              }
              wakeYield = () => {
                yielded = true
                finish('yield')
              }
              op.finally(() => finish('done'))
              armPendingYield()
            })
            activeDrainSessionId = null
            if (outcome === 'yield' && yielded) {
              // Hand the stalled root command over to its per-tab sessionQueue so follow-up
              // commands on the same tab keep strict FIFO while browser-level Target.attachToTarget
              // / Target.createTarget proceed immediately without hitting client timeouts.
              adoptInflightIntoSessionQueue(item.sessionId, op)
            }
          } else {
            try { await op } finally {
              activeDrainSessionId = null
            }
          }
        }
      } finally {
        clearPendingYield()
        activeDrainSessionId = null
        draining = false
      }
    }
    const enqueueSession = (sid, raw) => {
      let q = sessionQueues.get(sid)
      if (!q) {
        q = { items: [], draining: false, donePromise: null }
        sessionQueues.set(sid, q)
      }
      q.items.push(raw)
      if (q.draining) return
      q.draining = true
      q.donePromise = (async () => {
        try {
          while (q.items.length > 0 && isActive() && sessions.has(sid)) {
            const nextRaw = q.items.shift()
            try { await handleMessage(nextRaw) } catch {}
          }
        } finally {
          q.draining = false
          q.donePromise = null
          if (q.items.length === 0 && sessionQueues.get(sid) === q) sessionQueues.delete(sid)
        }
      })()
    }
    socket.on('message', raw => {
      if (!isActive()) return
      let parsedMsg = null
      try {
        parsedMsg = JSON.parse(raw.toString())
      } catch {
        return
      }
      const parsedMethod = typeof parsedMsg?.method === 'string' ? parsedMsg.method : ''
      const parsedSessionId = typeof parsedMsg?.sessionId === 'string' ? parsedMsg.sessionId : null
      const isChildCommand = Boolean(parsedSessionId && sessions.get(parsedSessionId)?.nativeId)
      if (OUT_OF_BAND_METHODS.has(parsedMethod) || isChildCommand) {
        void handleMessage(raw).catch(() => {})
        return
      }
      // Isolate healthy tabs from another tab's hung root command while preserving strict per-tab FIFO
      // (never route a session onto sessionQueues if an earlier command for the same session is still
      // queued in pending[]) and keeping browser-level Target.attachToTarget/Target.createTarget behind drain().
      const hasPendingForSession = parsedSessionId !== null && pending.some(item => item.sessionId === parsedSessionId)
      if (parsedSessionId && sessions.has(parsedSessionId) && !hasPendingForSession
        && (sessionQueues.has(parsedSessionId) || (draining && activeDrainSessionId !== null && parsedSessionId !== activeDrainSessionId))) {
        enqueueSession(parsedSessionId, raw)
        return
      }
      const queueBudgetMs = parsedSessionId === null && parsedMethod === 'Target.attachToTarget'
        ? Math.max(1_000, Math.min(1_800, this.#cdpCommandTimeoutMs))
        : (parsedSessionId === null && parsedMethod === 'Target.createTarget'
            ? Math.max(1_000, Math.min(12_000, this.#cdpCommandTimeoutMs))
            : null)
      pending.push({
        raw,
        id: parsedMsg?.id,
        method: parsedMethod,
        sessionId: parsedSessionId,
        deadlineAt: queueBudgetMs !== null ? Date.now() + queueBudgetMs : null,
      })
      armPendingYield()
      void drain()
    })
    socket.on('close', () => { void end() })
  }

  #targetInfo(entry) {
    const contents = this.#liveContents(entry)
    const liveUrl = contents?.getURL() || ''
    // Keep uncommitted popups (both opener-linked and rel="noopener"/target="_blank")
    // reporting empty url + openerId (matching Chromium CDP) so CdpContext holds them in
    // pendingPopups and performWrite's targetWatch tracks them until navigation commits,
    // while exposing canAccessOpener separately so CdpPage.opener() returns null for noopener.
    const uncommittedPopup = Boolean(entry.openerId && entry.initialLoading && !liveUrl)
    return {
      targetId: entry.tabId, type: 'page', title: contents?.getTitle() || entry.fallbackTitle || '',
      url: uncommittedPopup ? '' : (liveUrl || entry.fallbackUrl || 'about:blank'),
      ...(uncommittedPopup && entry.fallbackUrl ? { pendingUrl: entry.fallbackUrl } : {}),
      attached: entry.sessions.size > 0, canAccessOpener: entry.canAccessOpener !== false,
      dsbCreatedByBot: Boolean(entry.createdByBot),
      browserContextId: `bot:${entry.botId}`, ...(entry.openerId ? { openerId: entry.openerId } : {}),
    }
  }
}
