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

import { isSameLiveTarget, resolveRosterBot } from './target.js'

export { isSameLiveTarget, resolveRosterBot }

const matchesLiveTarget = (roster, sessionId, candidateId) => {
  if (!sessionId || !candidateId) return false
  if (isSameLiveTarget(roster, sessionId, candidateId)) return true
  const room = roster?.roomsById?.[sessionId]
  if (!room) return false
  return candidateId === room.id
    || (room.sessionId && candidateId === room.sessionId)
    || (Array.isArray(room.ownParts) && room.ownParts.includes(candidateId))
}

const normalizePathForCompare = (raw) => {
  if (typeof raw !== 'string') return ''
  let s = raw.trim()
  if (!s) return ''
  if (s.startsWith('\\\\?\\UNC\\') || s.startsWith('//?/UNC/')) {
    s = `//${s.slice(8)}`
  } else if (s.startsWith('\\\\?\\') || s.startsWith('//?/')) {
    s = s.slice(4)
  }
  const isUnc = s.startsWith('\\\\') || s.startsWith('//')
  s = s.replace(/\\/g, '/')
  let prefix = ''
  let caseInsensitive = false
  if (isUnc) {
    prefix = '//'
    s = s.replace(/^\/+/, '')
    caseInsensitive = true
  } else if (/^[A-Za-z]:(?:\/|$)/.test(s)) {
    prefix = `${s[0].toLowerCase()}:/`
    s = s.slice(s.length >= 3 && s[2] === '/' ? 3 : 2)
    caseInsensitive = true
  } else if (s.startsWith('/')) {
    prefix = '/'
    s = s.slice(1)
  }
  const parts = []
  for (const part of s.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop()
      else if (!prefix) parts.push('..')
    } else {
      parts.push(caseInsensitive ? part.toLowerCase() : part)
    }
  }
  return prefix + parts.join('/')
}

const resolveEntryPath = (filePath, root) => {
  const norm = normalizePathForCompare(filePath)
  if (!norm) return ''
  if (norm.startsWith('/') || /^[a-z]:\//.test(norm)) return norm
  const normRoot = normalizePathForCompare(root)
  if (!normRoot) return norm
  return normalizePathForCompare(`${normRoot}/${filePath}`)
}

const isPathWithinDir = (filePath, dirPath, root = null) => {
  const normDir = normalizePathForCompare(dirPath)
  const normFile = resolveEntryPath(filePath, root)
  if (!normDir || !normFile) return false
  if (normDir === '/' || /^[a-z]:\/$/.test(normDir)) return false
  if (normFile === normDir) return true
  const dirPrefix = normDir.endsWith('/') ? normDir : `${normDir}/`
  return normFile.startsWith(dirPrefix)
}

const allRosterBots = (roster) => {
  if (!roster || typeof roster !== 'object') return []
  const seen = new Map()
  if (Array.isArray(roster.bots)) {
    for (const bot of roster.bots) {
      if (bot?.id && !seen.has(bot.id)) seen.set(bot.id, bot)
    }
  }
  if (roster.byId && typeof roster.byId === 'object') {
    for (const bot of Object.values(roster.byId)) {
      if (bot?.id && !seen.has(bot.id)) seen.set(bot.id, bot)
    }
  }
  return [...seen.values()]
}

const isOtherPrivatePath = (filePath, root, roster, targetBotId) => {
  if (!filePath) return false
  for (const bot of allRosterBots(roster)) {
    if (bot?.private !== true) continue
    if (targetBotId && bot.id === targetBotId) continue
    if (bot.workDir && isPathWithinDir(filePath, bot.workDir, root)) return true
    if (Array.isArray(bot.extraDirs)) {
      for (const dir of bot.extraDirs) {
        if (dir && isPathWithinDir(filePath, dir, root)) return true
      }
    }
  }
  return false
}

// Read visible workspace context from UI state & browser pages store.
// Respects `panelVisible`: when the desktop/plugin side panel is closed or folded
// on narrow viewports, saved previews/file tabs are NOT reported as visible context.
// Enforces Bot & Private Bot isolation so another Bot's (especially a Private Bot's)
// open tabs, rightPanel previews, or workDir files never leak into the active session.
export function collectWorkspaceContext({ ui, roster, sessionId, browserPages, panelVisible } = {}) {
  const context = {}
  const bot = resolveRosterBot(roster, sessionId)
  const targetBotId = bot?.id ?? null
  const effectivePanelVisible = panelVisible !== undefined
    ? Boolean(panelVisible)
    : (ui?.details !== undefined ? Boolean(ui.details) : true)
  const detailsId = typeof ui?.details === 'string' && ui.details.trim() !== '' ? ui.details.trim() : null
  const panelMatchesTarget = !sessionId || !detailsId || matchesLiveTarget(roster, sessionId, detailsId)

  if (effectivePanelVisible && panelMatchesTarget && ui && typeof ui === 'object') {
    const rp = ui.rightPanel
    const isDesktopWorkspace = ui.view === undefined || ui.view === 'workspace'
    if (isDesktopWorkspace && rp && typeof rp === 'object') {
      const rawTab = typeof rp.tab === 'string' && rp.tab !== ''
        ? rp.tab
        : (typeof rp.active === 'string' ? rp.active : '')
      const isPreviewTab = rawTab === 'preview' || rawTab.startsWith('preview:')

      let entry = null
      if (isPreviewTab) {
        if (rp.previews && typeof rp.previews === 'object') {
          entry = rp.previews[rawTab]
            ?? (rp.activePreview ? rp.previews[rp.activePreview] : null)
            ?? (rawTab === 'preview' ? rp.previews[Object.keys(rp.previews)[0]] : null)
        }
        if (!entry && typeof rp.file === 'string' && rp.file.trim() !== '') {
          entry = {
            path: rp.file,
            line: rp.fileLine,
            endLine: rp.fileEndLine,
            sessionId: rp.fileSessionId,
            botId: rp.fileBotId,
            root: rp.fileRoot,
          }
        }
      }
      const entryBotId = typeof entry?.botId === 'string' && entry.botId.trim() !== '' ? entry.botId.trim() : null
      const entrySessionId = typeof entry?.sessionId === 'string' && entry.sessionId.trim() !== '' ? entry.sessionId.trim() : null
      const entryPath = typeof entry?.path === 'string' && entry.path.trim() !== '' ? entry.path.trim() : ''
      const entryOwnerAllowed = !sessionId || (
        (!entryBotId || matchesLiveTarget(roster, sessionId, entryBotId))
        && (!entrySessionId || matchesLiveTarget(roster, sessionId, entrySessionId))
      )
      const entryPrivateLeak = isOtherPrivatePath(entryPath, entry?.root ?? null, roster, targetBotId)
      const entryAllowed = entryOwnerAllowed && !entryPrivateLeak

      if (rawTab && (!isPreviewTab || entryAllowed)) {
        context.tab = isPreviewTab ? 'preview' : rawTab
      }
      if (entryPath && entryAllowed) {
        context.filePath = entryPath
        if (Number.isInteger(entry.line) && entry.line > 0) {
          context.line = entry.line
          if (Number.isInteger(entry.endLine) && entry.endLine >= entry.line) {
            context.endLine = entry.endLine
          }
        }
      }
    } else if (ui.fileTab && ui.fileTabs && typeof ui.fileTabs === 'object') {
      // DSH Web plugin side-app file tabs (stored on ui.fileTabs[subject]).
      // Mirror BotPanel: only attach a file tab when its owner matches the active live
      // target Bot and its app matches the current ui.view.
      const ownerId = ui.details
        ? (resolveRosterBot(roster, ui.details)?.id ?? roster?.roomsById?.[ui.details]?.id ?? ui.details)
        : (sessionId ? (resolveRosterBot(roster, sessionId)?.id ?? sessionId) : null)
      const ownerMatches = !sessionId || (ownerId !== null && matchesLiveTarget(roster, sessionId, ownerId))
      const list = ownerMatches && ownerId && Array.isArray(ui.fileTabs[ownerId]) ? ui.fileTabs[ownerId] : []
      const activeFile = list.find(item => item?.key === ui.fileTab && (!ui.view || item?.app === ui.view))
      if (activeFile) {
        const displayPath = typeof activeFile.displayPath === 'string' && activeFile.displayPath.trim() !== ''
          ? activeFile.displayPath.trim()
          : ''
        const rawPath = typeof activeFile.path === 'string' ? activeFile.path.trim() : ''
        const filePath = displayPath || rawPath
        const tabBotId = typeof activeFile.botId === 'string' && activeFile.botId.trim() !== '' ? activeFile.botId.trim() : null
        const tabSessionId = typeof activeFile.sessionId === 'string' && activeFile.sessionId.trim() !== '' ? activeFile.sessionId.trim() : null
        const tabOwnerAllowed = !sessionId || (
          (!tabBotId || matchesLiveTarget(roster, sessionId, tabBotId))
          && (!tabSessionId || matchesLiveTarget(roster, sessionId, tabSessionId))
        )
        const tabPrivateLeak = isOtherPrivatePath(rawPath || filePath, activeFile.root ?? null, roster, targetBotId)
          || isOtherPrivatePath(displayPath, activeFile.root ?? null, roster, targetBotId)
        if (tabOwnerAllowed && !tabPrivateLeak) {
          if (filePath) context.filePath = filePath
          if (typeof activeFile.app === 'string' && activeFile.app) context.tab = activeFile.app
        }
      } else if (typeof ui.view === 'string' && ui.view) {
        context.tab = ui.view === 'details' && typeof ui.tab === 'string' && ui.tab ? ui.tab : ui.view
      }
    } else if (typeof ui.view === 'string' && ui.view) {
      context.tab = ui.view === 'details' && typeof ui.tab === 'string' && ui.tab ? ui.tab : ui.view
    }
  }

  const browserViewActive = effectivePanelVisible && panelMatchesTarget && (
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
