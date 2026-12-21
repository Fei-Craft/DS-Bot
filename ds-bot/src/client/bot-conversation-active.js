import { currentPart } from './text.js'

// Keeps DSH's conversation surface active (never inert hero / workspace-picker mode)
// for blank Bot and group sessions in plugin mode.
//
// Bots with a custom working folder (`bot.workDir`) outside registered DSH workspaces
// intentionally create sessions by `cwd` alone (`#710`) so DSH's Agent-mode workspace
// sidebar is not polluted. When `/new-part`, TurnError recovery, or session recovery
// starts a clean (`bare: true`) part, that session has no turns (`blank: true`) and
// belongs to no DSH workspace. DSH's `ConversationContent` treats any blank session
// without a workspace as `inert` (locking `InputBar` with `disabled: true` and
// `contentEditable="false"` as a workspace-picker trigger), while DS Bot's conversation
// styles hide the workspace picker row — leaving the composer permanently dead.
//
// Registering a lightweight view target on `ctx.uiConversation.views` (only while DS Bot's
// conversation group is mounted, so Agent mode and Classic Agent `plain` sessions stay
// untouched) and activating it for blank team sessions causes DSH's `conversationPhase()`
// to report `'active'`, keeping `ConversationMainPanel` out of `hero` phase and `InputBar`
// editable immediately — without touching DSH's workspace registry or patching DSH.
export const BOT_ACTIVE_VIEW_TARGET = 'ds-bot:active'

const NOOP = () => {}

const isTeamSession = (snap, sessionId) => Boolean(
  sessionId !== undefined
  && (snap?.byId?.[sessionId] !== undefined || snap?.roomsById?.[sessionId] !== undefined),
)

export function installBotConversationActive({ uiConversation, sessions, roster }) {
  if (
    typeof uiConversation?.views?.register !== 'function'
    || typeof uiConversation?.binding !== 'function'
    || typeof sessions?.binding !== 'function'
  ) {
    return NOOP
  }

  let disposed = false
  const activated = new WeakSet()
  const sessionUnsubs = new Map()

  const disposeView = uiConversation.views.register({
    target: BOT_ACTIVE_VIEW_TARGET,
    create: () => ({
      empty: true,
      replace: () => true,
      apply: () => true,
    }),
    isActive: () => true,
  })

  const stopWatchingSession = (sessionId) => {
    const off = sessionUnsubs.get(sessionId)
    if (off !== undefined) {
      sessionUnsubs.delete(sessionId)
      off()
    }
  }

  const activateIfBlank = (sessionId, row) => {
    if (disposed || !sessionId) return
    let binding
    try {
      binding = sessions.binding(sessionId)
    } catch {
      return
    }
    if (binding === undefined) return
    if (activated.has(binding)) {
      stopWatchingSession(sessionId)
      return
    }
    const snap = binding.session?.getSnapshot?.()
    const summaryBlank = row?.blank
    // Preserve DSH's `settling` phase while a non-blank session replays its history:
    // activate only when the session is known blank (from list summary or settled open
    // state), never while an existing-history session is still loading.
    const isBlank = summaryBlank === true
      || (snap?.blank === true && (summaryBlank !== false || snap?.openState !== 'loading'))
    if (isBlank) {
      stopWatchingSession(sessionId)
      activated.add(binding)
      try {
        uiConversation.binding(binding).activate(BOT_ACTIVE_VIEW_TARGET)
      } catch {
        activated.delete(binding)
      }
      return
    }
    // If a team session is still loading with a stale/missing summary, watch until it
    // settles in case it turns out blank once opened.
    if (snap?.openState === 'loading' && typeof binding.session?.subscribe === 'function' && !sessionUnsubs.has(sessionId)) {
      const off = binding.session.subscribe(() => {
        if (disposed) return
        const latest = binding.session?.getSnapshot?.()
        if (latest?.openState !== 'loading') stopWatchingSession(sessionId)
        sync()
      })
      sessionUnsubs.set(sessionId, off)
    }
  }

  const sync = () => {
    if (disposed) return
    const rosterSnap = roster?.getSnapshot?.()
    if (!rosterSnap?.ready) return
    const byId = sessions.list?.getSnapshot?.()?.byId ?? {}
    const candidateIds = new Set()
    for (const row of Object.values(byId)) {
      if (isTeamSession(rosterSnap, row?.id)) candidateIds.add(row.id)
    }
    for (const bot of rosterSnap.bots ?? []) {
      const id = currentPart(bot)
      if (id) candidateIds.add(id)
    }
    for (const room of rosterSnap.rooms ?? []) {
      const id = room?.sessionId ?? room?.id
      if (id) candidateIds.add(id)
    }
    const activeIds = new Set()
    for (const id of candidateIds) {
      let binding
      try {
        binding = sessions.binding(id)
      } catch {
        continue
      }
      if (binding === undefined) continue
      activeIds.add(id)
      activateIfBlank(id, byId[id])
    }
    for (const id of Array.from(sessionUnsubs.keys())) {
      if (!activeIds.has(id)) stopWatchingSession(id)
    }
  }

  const offList = sessions.list?.subscribe?.(sync) ?? NOOP
  const offRoster = roster?.subscribe?.(sync) ?? NOOP
  sync()

  return () => {
    if (disposed) return
    disposed = true
    offList()
    offRoster()
    for (const id of Array.from(sessionUnsubs.keys())) stopWatchingSession(id)
    disposeView()
  }
}
