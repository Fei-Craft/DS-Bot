// Bot DM inline session controls inside the composer footer:
//   - Model & thinking level picker (reusing `ModelMenu`)
//   - Permission preset picker (reusing `PermissionPicker`)
//   - Working folder picker (reusing `WorkingFolders`)
// Every change persists through `actions.updateBot(bot.id, patch)` so the footer
// stays synchronized with `DetailsDrawer` via the shared roster store.
import { createElement as h, useCallback, useEffect, useRef } from 'react'
import { WorkingFolders } from '../../../ds-bot/src/client/folder-menu.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { ModelMenu } from '../../../ds-bot/src/client/model-menu.js'
import { PermissionPicker } from '../../../ds-bot/src/client/permission-picker.js'

const getDeepActiveElement = () => {
  if (typeof document === 'undefined') return null
  let active = document.activeElement
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement
  }
  return active
}

const isFocusInClosingMenuOrBody = (active) => {
  if (!active) return true
  if (typeof document !== 'undefined' && (active === document.body || active === document.documentElement)) return true
  if (active.isConnected === false) return true
  const menu = typeof active.closest === 'function' ? active.closest('.bt-menu, [role="menu"], [role="listbox"]') : null
  return Boolean(menu?.hasAttribute?.('data-leaving'))
}

export function BotControls({
  bot,
  roster,
  actions,
  disabled = false,
  modelDisabled = disabled,
  waitingForModel = false,
  openModelRef,
  openPermissionRef,
  openFolderRef,
  pendingPickerRef,
  onSelectDone,
  fieldRef,
  onReady,
}) {
  const flushStateRef = useRef({ onReady, disabled, modelDisabled })
  flushStateRef.current = { onReady, disabled, modelDisabled }
  useEffect(() => {
    if (!bot) return
    const { onReady: readyCb, disabled: ctrlDisabled, modelDisabled: mdlDisabled } = flushStateRef.current
    readyCb?.()
    const pending = pendingPickerRef?.current
    if (!pending) return
    pendingPickerRef.current = null
    if (pending.botId !== bot.id) return
    const { kind } = pending
    if (kind === 'model') {
      if (!mdlDisabled) openModelRef?.current?.()
    } else if (!ctrlDisabled) {
      (kind === 'permission' ? openPermissionRef : openFolderRef)?.current?.()
    }
  }, [bot?.id, pendingPickerRef, openModelRef, openPermissionRef, openFolderRef])

  const handleAfterPick = useCallback((reason) => {
    if (reason === 'escape') return
    if (typeof onSelectDone === 'function') {
      onSelectDone(reason)
      return
    }
    const focus = () => {
      if ((reason === 'outside' || reason === 'scroll') && !isFocusInClosingMenuOrBody(getDeepActiveElement())) return
      fieldRef?.current?.focus?.({ preventScroll: true })
    }
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focus)
    else focus()
  }, [onSelectDone, fieldRef])

  const run = useCallback(task => Promise.resolve(task).then(
    value => value !== false,
    (failure) => {
      actions?.reportError?.(failure, 'bot-controls')
      return false
    },
  ), [actions])

  if (!bot) return null

  const permissions = roster?.permissions
  const hasPermissions = Boolean(permissions?.options?.length)

  return h('div', { className: 'dsb-bot-controls', 'data-bot-controls': '' },
    h(ModelMenu, {
      key: `model:${bot.id}`,
      bot,
      roster,
      actions,
      run,
      compact: true,
      align: 'left',
      disabled: modelDisabled,
      attention: waitingForModel && !modelDisabled,
      emptyLabel: waitingForModel ? t('Pick a model') : undefined,
      openRef: openModelRef,
      onAfterPick: handleAfterPick,
    }),
    hasPermissions ? h(PermissionPicker, {
      key: `perm:${bot.id}`,
      catalog: permissions,
      saved: bot.permission ?? permissions.defaultPreset,
      repick: bot.permission === undefined,
      compact: true,
      align: 'left',
      disabled,
      openRef: openPermissionRef,
      onAfterPick: handleAfterPick,
      onPick: permission => run(actions.updateBot(bot.id, { permission })),
    }) : null,
    h(WorkingFolders, {
      key: `folder:${bot.id}`,
      workDir: bot.workDir,
      extraDirs: bot.extraDirs ?? [],
      multiple: bot.private !== true,
      compact: true,
      pill: true,
      align: 'left',
      actions,
      run,
      disabled,
      openRef: openFolderRef,
      onAfterPick: handleAfterPick,
      onChange: patch => run(actions.updateBot(bot.id, patch)),
    }))
}
