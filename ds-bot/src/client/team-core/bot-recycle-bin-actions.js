// On-demand recycle-bin delete, Undo toast, restore-message formatting, and empty-bin helpers.
// Loaded lazily by `team-core/actions.js` so cold-start eager JS stays lean on desktop.
import { t } from '../i18n.js'

export function formatRestoredBotToast(restored, fallbackName) {
  const restoredName = restored?.restoredBot?.name ?? fallbackName
  const dropped = Array.isArray(restored?.restoredBot?.droppedCapabilities) ? restored.restoredBot.droppedCapabilities : []
  const sessionWarning = restored?.restoredBot?.sessionWarning === true
  const baseText = dropped.length > 0
    ? t('{name} restored. Removed unavailable capabilities: {capabilities}. Secrets, schedules, group chats, event watches, browser profiles, and auxiliary history were not preserved; re-attach or re-enable if needed.', { name: restoredName, capabilities: dropped.join(', ') })
    : t('{name} restored. Secrets, schedules, group chats, event watches, browser profiles, and auxiliary history were not preserved; re-attach or re-enable if needed.', { name: restoredName })
  return sessionWarning
    ? `${baseText} ${t('Chat history could not be unarchived; open the Bot to retry or start a fresh chat.')}`
    : baseText
}

function watchUndoGeneration({ undoWatch, roster, ui, token, targetId, targetDeletedAt, minRevision }) {
  undoWatch.off?.()
  undoWatch.off = undefined
  if (targetDeletedAt === undefined || typeof roster?.subscribe !== 'function') return
  const check = () => {
    const curToast = ui.getSnapshot?.()?.toast
    if (curToast?.token !== token) {
      undoWatch.off?.()
      undoWatch.off = undefined
      return
    }
    const snap = roster.getSnapshot?.()
    if (minRevision !== undefined && !(Number.isFinite(snap?.revision) && snap.revision >= minRevision)) return
    const deletedList = snap?.deletedBots
    if (Array.isArray(deletedList) && !deletedList.some(item => item.id === targetId && item.deletedAt === targetDeletedAt)) {
      undoWatch.off?.()
      undoWatch.off = undefined
      ui.set(cur => (cur.toast?.token === token ? { ...cur, toast: null } : cur))
    }
  }
  undoWatch.off = roster.subscribe(check)
}

export async function runDeleteBot({ id, call, after, roster, ui, noteClientError, undoWatch }) {
  const botName = roster.getSnapshot().byId?.[id]?.name ?? t('Bot')
  let result
  try {
    result = await after(call('delete-bot', { id }))
  } catch (error) {
    await after(Promise.resolve()).catch(() => {})
    throw error
  }
  const hasWarnings = Array.isArray(result?.warnings) && result.warnings.length > 0
  const deleteRevision = Number.isFinite(result?.revision) ? result.revision : undefined
  const deletedEntry = (result?.deletedBots ?? roster.getSnapshot().deletedBots ?? []).find(item => item.id === id)
  const deletedAt = Number.isFinite(deletedEntry?.deletedAt) ? deletedEntry.deletedAt : undefined
  const undoToken = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  ui.set(state => ({
    ...state,
    toast: {
      text: hasWarnings
        ? t('{name} moved to Recently deleted (some cleanup steps failed; check logs)', { name: botName })
        : t('{name} moved to Recently deleted', { name: botName }),
      tone: 'info',
      action: {
        label: t('Undo'),
        run: () => {
          undoWatch.off?.()
          undoWatch.off = undefined
          if (deletedAt !== undefined) {
            const snap = roster.getSnapshot()
            const snapshotFresh = deleteRevision === undefined || (Number.isFinite(snap?.revision) && snap.revision >= deleteRevision)
            const currentDeleted = snap?.deletedBots
            if (snapshotFresh && Array.isArray(currentDeleted) && !currentDeleted.some(item => item.id === id && item.deletedAt === deletedAt)) {
              ui.set(cur => (cur.toast?.token === undoToken ? { ...cur, toast: null } : cur))
              return
            }
          }
          void after(call('restore-bot', deletedAt === undefined ? { id } : { id, deletedAt })).then((restored) => {
            const fallbackName = roster.getSnapshot().byId?.[id]?.name ?? botName
            const text = formatRestoredBotToast(restored, fallbackName)
            ui.set(cur => (cur.toast?.token !== undefined && cur.toast.token !== undoToken ? cur : {
              ...cur,
              toast: {
                text,
                tone: 'info',
                token: Date.now(),
              },
            }))
          }, (error) => {
            noteClientError('restore-bot', error)
            ui.set(cur => ({
              ...cur,
              toast: { text: error?.message ?? String(error), token: Date.now() },
            }))
          })
        },
      },
      token: undoToken,
    },
  }))
  watchUndoGeneration({ undoWatch, roster, ui, token: undoToken, targetId: id, targetDeletedAt: deletedAt, minRevision: deleteRevision })
  return result
}

export async function runEmptyDeletedBots({ targets, call, after }) {
  try {
    const body = Array.isArray(targets)
      ? (targets.every(item => item !== null && typeof item === 'object') ? { entries: targets } : { ids: targets })
      : undefined
    return await after(call('empty-deleted-bots', body))
  } catch (error) {
    // Partial empty commits successfully purged entries before throwing for failed ones;
    // refresh the roster so already-deleted items disappear from Recently deleted.
    await after(Promise.resolve()).catch(() => {})
    throw error
  }
}
