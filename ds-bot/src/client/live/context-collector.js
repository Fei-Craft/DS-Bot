// Collects lightweight structured workspace context for Live voice turns
// (currently open preview file, active browser page, or highlighted text).
// Never captures screens or reads files silently; only summarizes state already
// visible in the user's open right panel / selection.
const MAX_SELECTION = 400
const MAX_TITLE = 120
const MAX_URL = 240

const HARD_BLOCKED_SELECTION_SELECTOR = [
  '[hidden]',
  '[inert]',
  '[data-leaving]',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[aria-modal="true"]',
  '.bt-modal',
  '.dsb-dialog',
  '.dsb-signin-dialog',
  '.dsb-risk-dialog',
  '.dsb-engine-page',
  '.bt-settings',
  '.bt-overlay',
  '.bt-palette',
  '.bt-inbox',
  '.bt-new-chat',
  '.bt-side',
  '.dsb-side',
  '.dsb-sidebar-plugin-panel',
  '.bt-island',
  '.bt-live-pod',
  '.dsb-secret',
  'input[type="password"]',
].join(',')

const BLOCKED_SELECTION_SELECTOR = `${HARD_BLOCKED_SELECTION_SELECTOR},[aria-hidden="true"]`

// Trusted decorative or non-selectable gutter chrome carrying aria-hidden="true" inside
// code previews, diffs, KaTeX math, and inline icons so multi-line code or math selections
// are not discarded while genuine hidden content and .dsb-secret remain strictly blocked.
const BENIGN_ARIA_HIDDEN_SELECTOR = [
  '.dsb-pv-ln',
  '.dsb-code-num',
  '.dsb-diff-num',
  '.katex-html',
  'svg',
].join(',')

const isBenignAriaHiddenNode = (node) => {
  if (!node || typeof node !== 'object' || typeof node.closest !== 'function') return false
  if (node.closest(HARD_BLOCKED_SELECTION_SELECTOR)) return false
  return Boolean(node.closest(BENIGN_ARIA_HIDDEN_SELECTOR))
}

const hasBlockedSelectionAncestor = (el) => {
  if (!el || typeof el !== 'object' || typeof el.closest !== 'function') return true
  if (el.closest(HARD_BLOCKED_SELECTION_SELECTOR)) return true
  let cur = el
  while (cur && typeof cur.closest === 'function') {
    const ariaHidden = cur.closest('[aria-hidden="true"]')
    if (!ariaHidden) return false
    if (!isBenignAriaHiddenNode(ariaHidden)) return true
    cur = ariaHidden.parentElement ?? ariaHidden.parentNode ?? null
  }
  return false
}

const toElement = (node) => {
  if (!node || typeof node !== 'object') return null
  if (typeof node.closest === 'function') return node
  if (node.parentElement && typeof node.parentElement.closest === 'function') return node.parentElement
  if (node.parentNode && typeof node.parentNode.closest === 'function') return node.parentNode
  return null
}

const attr = (el, name) => {
  const val = el?.getAttribute?.(name)
  return typeof val === 'string' && val.trim() !== '' ? val.trim() : null
}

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

const isAbsoluteNormPath = norm => norm.startsWith('/') || /^[a-z]:\//.test(norm)

const resolveEntryPath = (filePath, root) => {
  const norm = normalizePathForCompare(filePath)
  if (!norm) return ''
  if (isAbsoluteNormPath(norm)) return norm
  const normRoot = normalizePathForCompare(root)
  if (!normRoot) return norm
  return normalizePathForCompare(`${normRoot}/${filePath}`)
}

const resolveWorkDirFor = (roster, candidateSessionId, candidateBotId) => {
  if (!roster || typeof roster !== 'object') return null
  if (candidateSessionId) {
    const room = roster.roomsById?.[candidateSessionId]
      ?? (Array.isArray(roster.rooms)
        ? roster.rooms.find(r => r && (
          r.id === candidateSessionId
          || r.sessionId === candidateSessionId
          || (Array.isArray(r.parts) && r.parts.includes(candidateSessionId))
          || (Array.isArray(r.ownParts) && r.ownParts.includes(candidateSessionId))
        ))
        : null)
    if (room) {
      if (typeof room.workDir === 'string' && room.workDir.trim() !== '') return room.workDir.trim()
      if (candidateBotId) {
        const member = resolveRosterBot(roster, candidateBotId)
        if (typeof member?.workDir === 'string' && member.workDir.trim() !== '') return member.workDir.trim()
      }
      return null
    }
  }
  const ownerBot = (candidateBotId ? resolveRosterBot(roster, candidateBotId) : null)
    ?? (candidateSessionId ? resolveRosterBot(roster, candidateSessionId) : null)
  return typeof ownerBot?.workDir === 'string' && ownerBot.workDir.trim() !== '' ? ownerBot.workDir.trim() : null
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
  const resolved = resolveEntryPath(filePath, root)
  if (!resolved) return false
  const isRelativeUnresolved = !isAbsoluteNormPath(resolved)
  const matchesProtectedEntry = (entry) => {
    if (!entry || typeof entry !== 'object') return false
    if (targetBotId && entry.id && entry.id === targetBotId) return false
    // Fail closed when a relative path cannot be resolved to an absolute location
    // while another Private Bot or privateArchive exists in the roster.
    if (isRelativeUnresolved) return true
    if (entry.workDir && isPathWithinDir(filePath, entry.workDir, root)) return true
    if (Array.isArray(entry.extraDirs)) {
      for (const dir of entry.extraDirs) {
        if (dir && isPathWithinDir(filePath, dir, root)) return true
      }
    }
    return false
  }
  for (const bot of allRosterBots(roster)) {
    if (bot?.private !== true) continue
    if (matchesProtectedEntry(bot)) return true
  }
  if (Array.isArray(roster?.privateArchives)) {
    for (const archive of roster.privateArchives) {
      if (matchesProtectedEntry(archive)) return true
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
  const rightPanelSessionId = typeof ui?.rightPanel?.sessionId === 'string' && ui.rightPanel.sessionId.trim() !== ''
    ? ui.rightPanel.sessionId.trim()
    : null
  const subjectId = typeof ui?.subject === 'string' && ui.subject.trim() !== ''
    ? ui.subject.trim()
    : null
  const readingRightPanel = Boolean(
    ui && typeof ui === 'object'
    && (ui.view === undefined || ui.view === 'workspace')
    && ui.rightPanel && typeof ui.rightPanel === 'object'
  )
  const applicableOwners = [
    detailsId,
    ...(readingRightPanel || !detailsId ? [rightPanelSessionId] : []),
    subjectId,
  ].filter(Boolean)
  const panelOwnerId = applicableOwners[0] ?? null
  const panelMatchesTarget = !sessionId || applicableOwners.every(owner => matchesLiveTarget(roster, sessionId, owner))

  const isPreviewEntryAllowed = (entry) => {
    if (!entry || typeof entry !== 'object') return false
    const entryBotId = typeof entry.botId === 'string' && entry.botId.trim() !== '' ? entry.botId.trim() : null
    const entrySessionId = typeof entry.sessionId === 'string' && entry.sessionId.trim() !== '' ? entry.sessionId.trim() : null
    const entryPath = typeof entry.path === 'string' && entry.path.trim() !== '' ? entry.path.trim() : ''
    const hasOwner = Boolean(entryBotId || entrySessionId)
    const ownerAllowed = !sessionId || (
      hasOwner
      && (!entryBotId || matchesLiveTarget(roster, sessionId, entryBotId))
      && (!entrySessionId || matchesLiveTarget(roster, sessionId, entrySessionId))
    )
    const entryRoot = (typeof entry.root === 'string' && entry.root.trim() !== '' ? entry.root.trim() : null)
      ?? (typeof entry.resolvedRoot === 'string' && entry.resolvedRoot.trim() !== '' ? entry.resolvedRoot.trim() : null)
      ?? resolveWorkDirFor(roster, entrySessionId ?? sessionId, entryBotId ?? targetBotId)
      ?? (typeof bot?.workDir === 'string' && bot.workDir.trim() !== '' ? bot.workDir.trim() : null)
    const privateLeak = isOtherPrivatePath(entryPath, entryRoot, roster, targetBotId)
    return ownerAllowed && !privateLeak
  }

  let panelContentAllowed = effectivePanelVisible && panelMatchesTarget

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
      const entryPath = typeof entry?.path === 'string' && entry.path.trim() !== '' ? entry.path.trim() : ''
      const entryAllowed = isPreviewEntryAllowed(entry)
      if (isPreviewTab && !entryAllowed) panelContentAllowed = false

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
      const ownerId = panelOwnerId
        ? (resolveRosterBot(roster, panelOwnerId)?.id ?? roster?.roomsById?.[panelOwnerId]?.id ?? panelOwnerId)
        : (sessionId ? (resolveRosterBot(roster, sessionId)?.id ?? sessionId) : null)
      const ownerMatches = !sessionId || (ownerId !== null && matchesLiveTarget(roster, sessionId, ownerId))
      if (!ownerMatches) panelContentAllowed = false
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
        const tabRoot = (typeof activeFile.root === 'string' && activeFile.root.trim() !== '' ? activeFile.root.trim() : null)
          ?? (typeof activeFile.resolvedRoot === 'string' && activeFile.resolvedRoot.trim() !== '' ? activeFile.resolvedRoot.trim() : null)
          ?? resolveWorkDirFor(roster, tabSessionId ?? ownerId ?? sessionId, tabBotId ?? targetBotId)
          ?? (typeof bot?.workDir === 'string' && bot.workDir.trim() !== '' ? bot.workDir.trim() : null)
        const rawNorm = normalizePathForCompare(rawPath)
        const displayNorm = normalizePathForCompare(displayPath)
        const tabPrivateLeak = isOtherPrivatePath(rawPath || filePath, tabRoot, roster, targetBotId)
          || (displayPath && (!rawPath || !isAbsoluteNormPath(rawNorm) || isAbsoluteNormPath(displayNorm))
            ? isOtherPrivatePath(displayPath, tabRoot, roster, targetBotId)
            : false)
        if (tabOwnerAllowed && !tabPrivateLeak) {
          if (filePath) context.filePath = filePath
          if (typeof activeFile.app === 'string' && activeFile.app) context.tab = activeFile.app
        } else {
          panelContentAllowed = false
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

  // Fail-closed DOM selection capture: only include highlighted text when BOTH
  // selection endpoints reside in the same verified container owned by the active
  // Live target (never across another Bot's chat, Private Bot's preview, dialogs,
  // settings, sidebar, secrets, hidden panes, or unowned DOM regions).
  const isPanelEndpointAllowed = (el, panelEl) => {
    if (!panelContentAllowed) return false
    const panelSubject = attr(panelEl, 'data-bt-subject')
    if (sessionId && panelSubject && !matchesLiveTarget(roster, sessionId, panelSubject)) return false
    const wsBody = el.closest('.dsb-ws-body')
    const wsSession = attr(wsBody, 'data-bt-session')
    if (sessionId && wsSession && !matchesLiveTarget(roster, sessionId, wsSession)) return false
    const term = el.closest('.dsb-term[data-session-id]')
    const termSession = attr(term, 'data-session-id')
    if (sessionId && termSession && !matchesLiveTarget(roster, sessionId, termSession)) return false
    const previewPane = el.closest('.dsb-ws-pane[data-preview-tab]')
    let paneOwnerProven = false
    if (previewPane) {
      const paneBot = attr(previewPane, 'data-bt-bot')
      const paneSession = attr(previewPane, 'data-bt-session')
      if (sessionId && paneBot && !matchesLiveTarget(roster, sessionId, paneBot)) return false
      if (sessionId && paneSession && !matchesLiveTarget(roster, sessionId, paneSession)) return false
      paneOwnerProven = Boolean(paneBot || paneSession)
      const tabId = attr(previewPane, 'data-preview-tab')
      const entry = tabId && ui?.rightPanel?.previews && typeof ui.rightPanel.previews === 'object'
        ? ui.rightPanel.previews[tabId]
        : null
      if (entry) {
        if (!isPreviewEntryAllowed(entry)) return false
      } else if (sessionId && !paneOwnerProven) {
        return false
      }
    }
    if (sessionId && !panelOwnerId && ui?.details !== true && !panelSubject && !wsSession && !termSession && !paneOwnerProven) {
      return false
    }
    return true
  }

  const isChatSelectionAllowed = (anchorEl, focusEl, chatEl) => {
    const anchorMsg = anchorEl.closest('[data-bt-message-session]')
    const focusMsg = focusEl.closest('[data-bt-message-session]')
    const anchorMsgSession = attr(anchorMsg, 'data-bt-message-session')
    const focusMsgSession = attr(focusMsg, 'data-bt-message-session')
    if (sessionId) {
      if (anchorMsgSession && !matchesLiveTarget(roster, sessionId, anchorMsgSession)) return false
      if (focusMsgSession && !matchesLiveTarget(roster, sessionId, focusMsgSession)) return false
    }
    if (chatEl) {
      const containerSession = attr(chatEl, 'data-bt-session')
        ?? attr(chatEl.querySelector?.('.bt-head[data-bt-session]'), 'data-bt-session')
        ?? attr(chatEl.parentElement?.querySelector?.('.bt-head[data-bt-session]'), 'data-bt-session')
        ?? attr(chatEl.closest?.('[data-bt-center]')?.querySelector?.('.bt-head[data-bt-session]'), 'data-bt-session')
      if (sessionId) {
        if (containerSession) return matchesLiveTarget(roster, sessionId, containerSession)
        return Boolean(anchorMsgSession && focusMsgSession)
      }
      return true
    }
    return Boolean(anchorMsgSession && focusMsgSession)
  }

  const isAllowedPair = (elA, elB, expectedRegion = null) => {
    if (
      !elA || !elB
      || hasBlockedSelectionAncestor(elA)
      || hasBlockedSelectionAncestor(elB)
    ) {
      return null
    }
    const panelA = elA.closest('.bt-panel')
    const panelB = elB.closest('.bt-panel')
    if (panelA || panelB) {
      if (
        panelA && panelA === panelB
        && (!expectedRegion || (expectedRegion.kind === 'panel' && expectedRegion.el === panelA))
        && isPanelEndpointAllowed(elA, panelA)
        && isPanelEndpointAllowed(elB, panelB)
      ) {
        return { kind: 'panel', el: panelA }
      }
      return null
    }
    const chatA = elA.closest('.dsb-chat, [data-bt-slot="main.conversation"], [data-bt-scroll]')
    const chatB = elB.closest('.dsb-chat, [data-bt-slot="main.conversation"], [data-bt-scroll]')
    if (chatA || chatB) {
      if (
        chatA && chatA === chatB
        && (!expectedRegion || (expectedRegion.kind === 'chat' && expectedRegion.el === chatA))
        && isChatSelectionAllowed(elA, elB, chatA)
      ) {
        return { kind: 'chat', el: chatA }
      }
      return null
    }
    if (
      (!expectedRegion || expectedRegion.kind === 'message')
      && isChatSelectionAllowed(elA, elB, null)
    ) {
      return { kind: 'message', el: null }
    }
    return null
  }

  const selectionRangesAllowed = (selection, region) => {
    if (
      typeof selection?.rangeCount !== 'number'
      || selection.rangeCount <= 0
      || typeof selection.getRangeAt !== 'function'
    ) {
      return true
    }
    for (let i = 0; i < selection.rangeCount; i += 1) {
      let range = null
      try { range = selection.getRangeAt(i) } catch { return false }
      if (!range || typeof range !== 'object') return false
      const startEl = toElement(range.startContainer)
      const endEl = toElement(range.endContainer)
      const commonEl = toElement(range.commonAncestorContainer)
      if (!startEl || !endEl) return false
      if (!isAllowedPair(startEl, endEl, region)) return false
      if (commonEl && hasBlockedSelectionAncestor(commonEl)) return false
      if (commonEl && typeof commonEl.querySelectorAll === 'function') {
        const blockedNodes = commonEl.querySelectorAll(BLOCKED_SELECTION_SELECTOR)
        if (blockedNodes && blockedNodes.length > 0) {
          for (const node of blockedNodes) {
            if (isBenignAriaHiddenNode(node)) continue
            if (typeof range.intersectsNode === 'function') {
              let hits = true
              try { hits = Boolean(range.intersectsNode(node)) } catch { hits = true }
              if (hits) return false
            } else if (typeof range.cloneContents !== 'function') {
              return false
            }
          }
        }
      }
      if (typeof range.cloneContents === 'function') {
        try {
          const frag = range.cloneContents()
          if (frag && typeof frag.querySelectorAll === 'function') {
            for (const node of frag.querySelectorAll(BLOCKED_SELECTION_SELECTOR)) {
              if (!isBenignAriaHiddenNode(node)) return false
            }
          } else if (frag?.querySelector?.(BLOCKED_SELECTION_SELECTOR)) {
            const hit = frag.querySelector(BLOCKED_SELECTION_SELECTOR)
            if (!isBenignAriaHiddenNode(hit)) return false
          }
        } catch {
          return false
        }
      }
    }
    return true
  }

  if (typeof window !== 'undefined' && typeof window.getSelection === 'function') {
    const selection = window.getSelection()
    if (selection && selection.isCollapsed !== true) {
      const rawSel = selection.toString?.() ?? ''
      const sel = clip(rawSel.replace(/\s+/g, ' '), MAX_SELECTION)
      if (sel.length >= 2) {
        const anchorEl = toElement(selection.anchorNode)
        const focusEl = toElement(selection.focusNode)
        const region = isAllowedPair(anchorEl, focusEl)
        if (region && selectionRangesAllowed(selection, region)) {
          context.selection = sel
        }
      }
    }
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
