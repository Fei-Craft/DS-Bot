// DSH's ConversationContent marks a blank Session `inert` (disabled with a
// "Choose workspace" trigger) when `hero` is true and no DSH workspace owns
// the Session. Bots and groups with a custom `workDir` outside registered DSH
// workspaces are created by `cwd` alone (#710), so `/new-part` (or a freshly
// created Bot) lands in that inert hero state (#3524).
//
// Registering a non-tabbed, non-inspection view definition on DSH's public
// `uiConversation.views` registry and activating it only on DS Bot's own team
// and group Sessions keeps `conversationPhase` in `'active'` (`hero = false`,
// `inert = false`) while preserving real `composerBlock`, InputBar's 9 child
// slots, and DSH's native workspace-picker behavior for Agent and external
// Sessions.
export const BOT_ACTIVE_VIEW = 'ds-bot:active'

export function installBotActiveConversation({
  uiConversation,
  uiSession,
  sessions,
  roster,
  isAgentSession,
}) {
  if (
    typeof uiConversation?.views?.register !== 'function'
    || typeof uiConversation?.binding !== 'function'
  ) {
    return () => {}
  }

  let disposed = false
  const activated = new WeakSet()

  const isTeamSession = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    if (typeof isAgentSession === 'function' && isAgentSession(sessionId)) return false
    const snap = roster?.getSnapshot?.()
    return snap?.byId?.[sessionId] !== undefined || snap?.roomsById?.[sessionId] !== undefined
  }

  const activateBinding = (binding) => {
    if (disposed || binding === undefined || binding === null || activated.has(binding)) return
    if (!isTeamSession(binding.sessionId)) return
    try {
      uiConversation.binding(binding).activate(BOT_ACTIVE_VIEW)
      activated.add(binding)
    } catch {
      // Session binding may have ended or been replaced mid-transition.
    }
  }

  const syncMain = () => {
    if (disposed) return
    const byId = sessions?.list?.getSnapshot?.()?.byId
    if (byId === undefined || byId === null) return
    for (const session of Object.values(byId)) {
      if ((session?.retainedBy?.mainView ?? 0) > 0 && isTeamSession(session.id)) {
        const binding = sessions.binding?.(session.id)
        if (binding !== undefined) activateBinding(binding)
      }
    }
  }

  const disposeView = uiConversation.views.register({
    target: BOT_ACTIVE_VIEW,
    create: () => ({ replace: () => true, apply: () => true }),
    isActive: () => true,
  })

  let offProvide = () => {}
  try {
    if (typeof uiSession?.provide === 'function') {
      offProvide = uiSession.provide({
        resolve: (binding) => {
          activateBinding(binding)
          return {}
        },
      })
    }
  } catch (error) {
    disposeView()
    throw error
  }

  const offList = typeof sessions?.list?.subscribe === 'function'
    ? sessions.list.subscribe(syncMain)
    : () => {}
  const offRoster = typeof roster?.subscribe === 'function'
    ? roster.subscribe(syncMain)
    : () => {}

  syncMain()

  return () => {
    if (disposed) return
    disposed = true
    offRoster()
    offList()
    offProvide()
    disposeView()
  }
}
