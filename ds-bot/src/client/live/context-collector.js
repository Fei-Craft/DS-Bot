// Collects lightweight structured workspace context for Live voice turns
// (currently open preview file, active browser page, or highlighted text).
// Never captures screens or reads files silently; only summarizes state already
// visible in the user's open right panel / selection.
const MAX_SELECTION = 400
const MAX_TITLE = 120
const MAX_URL = 240

const clip = (value, max) => {
  const s = typeof value === 'string' ? value.trim() : ''
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

const baseName = (filePath) => {
  const clean = String(filePath ?? '').replace(/[\\/]+$/, '')
  const sep = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  return sep >= 0 ? clean.slice(sep + 1) : clean
}

export const resolveRosterBot = (roster, id) => {
  if (!roster || !id) return null
  if (roster.byId?.[id]) return roster.byId[id]
  if (Array.isArray(roster.bots)) {
    const found = roster.bots.find(bot => bot?.id === id || bot?.sessionId === id || (Array.isArray(bot?.parts) && bot.parts.includes(id)))
    if (found) return found
  }
  if (roster.byId && typeof roster.byId === 'object') {
    for (const bot of Object.values(roster.byId)) {
      if (bot?.id === id || bot?.sessionId === id || (Array.isArray(bot?.parts) && bot.parts.includes(id))) return bot
    }
  }
  return null
}

// True when `voiceTarget` refers to the same Bot / conversation as `sessionId`,
// even when `bot.sessionId` differs from `bot.id`, parts rolled over, or `roster.byId`
// is only keyed by `bot.id`.
export const isSameLiveTarget = (roster, sessionId, voiceTarget) => {
  if (!voiceTarget || !sessionId) return false
  if (voiceTarget === sessionId) return true
  const currentBot = resolveRosterBot(roster, sessionId)
  if (!currentBot?.id) return false
  if (voiceTarget === currentBot.id || (currentBot.sessionId && voiceTarget === currentBot.sessionId)) return true
  const targetBot = resolveRosterBot(roster, voiceTarget)
  return Boolean(targetBot?.id && targetBot.id === currentBot.id)
}

// Read visible workspace context from UI state & browser pages store.
// Respects `panelVisible`: when the desktop/plugin side panel is closed or folded
// on narrow viewports, saved previews/file tabs are NOT reported as visible context.
export function collectWorkspaceContext({ ui, roster, sessionId, browserPages, panelVisible } = {}) {
  const context = {}
  const effectivePanelVisible = panelVisible !== undefined
    ? Boolean(panelVisible)
    : (ui?.details !== undefined ? Boolean(ui.details) : true)

  if (effectivePanelVisible && ui && typeof ui === 'object') {
    const rp = ui.rightPanel
    const isDesktopWorkspace = ui.view === undefined || ui.view === 'workspace'
    if (isDesktopWorkspace && rp && typeof rp === 'object') {
      const rawTab = typeof rp.tab === 'string' && rp.tab !== ''
        ? rp.tab
        : (typeof rp.active === 'string' ? rp.active : '')
      const isPreviewTab = rawTab === 'preview' || rawTab.startsWith('preview:')
      if (rawTab) context.tab = isPreviewTab ? 'preview' : rawTab

      let entry = null
      if (isPreviewTab) {
        if (rp.previews && typeof rp.previews === 'object') {
          entry = rp.previews[rawTab]
            ?? (rp.activePreview ? rp.previews[rp.activePreview] : null)
            ?? (rawTab === 'preview' ? rp.previews[Object.keys(rp.previews)[0]] : null)
        }
        if (!entry && typeof rp.file === 'string' && rp.file.trim() !== '') {
          entry = { path: rp.file, line: rp.fileLine, endLine: rp.fileEndLine }
        }
      }
      if (typeof entry?.path === 'string' && entry.path.trim() !== '') {
        context.filePath = entry.path.trim()
        if (Number.isInteger(entry.line) && entry.line > 0) {
          context.line = entry.line
          if (Number.isInteger(entry.endLine) && entry.endLine >= entry.line) {
            context.endLine = entry.endLine
          }
        }
      }
    } else if (ui.fileTab && ui.fileTabs && typeof ui.fileTabs === 'object') {
      // DSH Web plugin side-app file tabs (stored on ui.fileTabs[subject]).
      // Mirror BotPanel: only attach a file tab when its app matches the current ui.view.
      const ownerId = ui.details
        ? (resolveRosterBot(roster, ui.details)?.id ?? roster?.roomsById?.[ui.details]?.id ?? ui.details)
        : (sessionId ? (resolveRosterBot(roster, sessionId)?.id ?? sessionId) : null)
      const list = ownerId && Array.isArray(ui.fileTabs[ownerId]) ? ui.fileTabs[ownerId] : []
      const activeFile = list.find(item => item?.key === ui.fileTab && (!ui.view || item?.app === ui.view))
      if (activeFile) {
        const filePath = typeof activeFile.displayPath === 'string' && activeFile.displayPath.trim() !== ''
          ? activeFile.displayPath.trim()
          : (typeof activeFile.path === 'string' ? activeFile.path.trim() : '')
        if (filePath) context.filePath = filePath
        if (typeof activeFile.app === 'string' && activeFile.app) context.tab = activeFile.app
      } else if (typeof ui.view === 'string' && ui.view) {
        context.tab = ui.view === 'details' && typeof ui.tab === 'string' && ui.tab ? ui.tab : ui.view
      }
    } else if (typeof ui.view === 'string' && ui.view) {
      context.tab = ui.view === 'details' && typeof ui.tab === 'string' && ui.tab ? ui.tab : ui.view
    }
  }

  const bot = resolveRosterBot(roster, sessionId)
  const browserViewActive = effectivePanelVisible && (
    ui?.view === 'browser'
    || context.tab === 'browser'
  )
  const page = browserViewActive && bot?.id && browserPages ? browserPages[bot.id] : null
  if (page && typeof page.url === 'string' && page.url.trim() !== '' && page.url !== 'about:blank') {
    context.browserUrl = clip(page.url, MAX_URL)
    if (typeof page.title === 'string' && page.title.trim() !== '') {
      context.browserTitle = clip(page.title, MAX_TITLE)
    }
  }

  if (typeof window !== 'undefined' && typeof window.getSelection === 'function') {
    const rawSel = window.getSelection()?.toString?.() ?? ''
    const sel = clip(rawSel.replace(/\s+/g, ' '), MAX_SELECTION)
    if (sel.length >= 2) context.selection = sel
  }

  const parts = []
  if (context.filePath) {
    const loc = context.line
      ? (context.endLine ? `${baseName(context.filePath)}:${context.line}-${context.endLine}` : `${baseName(context.filePath)}:${context.line}`)
      : baseName(context.filePath)
    parts.push(loc)
  }
  if (context.browserTitle || context.browserUrl) {
    parts.push(context.browserTitle || context.browserUrl)
  }
  if (context.selection) {
    parts.push(`"${clip(context.selection, 36)}"`)
  }
  if (parts.length === 0 && !context.tab) return null

  return {
    ...context,
    label: parts[0] || context.tab || '',
    summary: parts.join(' · ') || context.tab || '',
  }
}

// Build the payload passed as `liveContext` on `send` RPCs.
export function buildLiveContextPayload({ attachWorkspace = false, workspace = null } = {}) {
  return {
    active: true,
    ...(attachWorkspace && workspace ? {
      workspace: {
        ...(workspace.tab ? { tab: workspace.tab } : {}),
        ...(workspace.filePath ? { filePath: workspace.filePath } : {}),
        ...(workspace.line ? { line: workspace.line } : {}),
        ...(workspace.endLine ? { endLine: workspace.endLine } : {}),
        ...(workspace.browserUrl ? { browserUrl: workspace.browserUrl } : {}),
        ...(workspace.browserTitle ? { browserTitle: workspace.browserTitle } : {}),
        ...(workspace.selection ? { selection: workspace.selection } : {}),
      },
    } : {}),
  }
}
