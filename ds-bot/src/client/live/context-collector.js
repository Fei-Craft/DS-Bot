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

// Read visible workspace context from UI state & browser pages store.
export function collectWorkspaceContext({ ui, roster, sessionId, browserPages } = {}) {
  const context = {}
  const rp = ui?.rightPanel
  if (rp && typeof rp === 'object') {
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
  }

  const bot = sessionId ? roster?.byId?.[sessionId] : null
  const page = bot?.id && browserPages ? browserPages[bot.id] : null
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
