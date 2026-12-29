import { formatMegabytes, type UpdateChannel } from '../team/app-update.ts'
import type { AppUpdateState } from '../team/app-update-store.ts'
import type { TranslateFn } from '../ui/i18n.ts'

export type { TranslateFn }

export type AppUpdateSnapshot = Pick<
  AppUpdateState,
  'currentVersion' | 'channel' | 'phase' | 'release' | 'bytesWritten' | 'totalBytes' | 'progress' | 'canInstall'
> & {
  cached: { sha256?: string | null } | null
  hasUpdate: boolean
}

export type AppUpdatePrimaryActionKind = 'checking' | 'cancel' | 'install' | 'installing' | 'download' | 'check'

export interface AppUpdatePrimaryAction {
  kind: AppUpdatePrimaryActionKind
  label: string
  disabled: boolean
  secondary?: boolean
}

export interface AppUpdateViewModel {
  pct: number | null
  statusLabel: string
  statusTone: 'danger' | 'accent' | 'muted'
  releaseSize: string
  writtenLabel: string
  totalLabel: string
  shortSha: string | undefined
  showSha: boolean
  primaryAction: AppUpdatePrimaryAction
}

export function deriveAppUpdateView(update: AppUpdateSnapshot, translate: TranslateFn): AppUpdateViewModel {
  const pct = update.progress >= 0 ? Math.round(update.progress * 100) : null
  const statusLabel = (() => {
    switch (update.phase) {
      case 'checking': return translate('Checking for updates…')
      case 'up-to-date': return translate('Up to date')
      case 'available': return translate('{version} available', { version: update.release?.version ?? '' })
      case 'downloading': return pct !== null ? translate('Downloading {pct}%', { pct }) : translate('Downloading…')
      case 'ready': return translate('Ready to install')
      case 'installing': return translate('Opening installer…')
      case 'error': return translate('Update failed')
      default: return translate('Not checked yet')
    }
  })()

  const statusTone: 'danger' | 'accent' | 'muted' = update.phase === 'error'
    ? 'danger'
    : update.phase === 'available' || update.phase === 'ready'
      ? 'accent'
      : 'muted'

  const releaseSize = update.release?.size ? formatMegabytes(update.release.size) : ''
  const writtenLabel = update.bytesWritten > 0 ? formatMegabytes(update.bytesWritten) : ''
  const totalLabel = update.totalBytes > 0 ? formatMegabytes(update.totalBytes) : releaseSize
  const shortSha = update.cached?.sha256
    ? `${update.cached.sha256.slice(0, 12)}…`
    : update.release?.sha256
      ? `${update.release.sha256.slice(0, 12)}…`
      : undefined
  const showSha = shortSha !== undefined && (update.hasUpdate || update.phase === 'ready')

  const primaryAction: AppUpdatePrimaryAction = (() => {
    if (update.phase === 'checking') {
      return { kind: 'checking', label: translate('Checking for updates…'), disabled: true }
    }
    if (update.phase === 'downloading') {
      return { kind: 'cancel', label: translate('Cancel download'), secondary: true, disabled: false }
    }
    if (update.phase === 'ready' && update.release !== null) {
      return {
        kind: 'install',
        label: update.canInstall
          ? translate('Install {version}', { version: update.release.version })
          : translate('Allow installing updates'),
        disabled: false,
      }
    }
    if (update.phase === 'installing') {
      return { kind: 'installing', label: translate('Opening installer…'), disabled: true }
    }
    if (update.hasUpdate && update.release !== null) {
      const label = releaseSize
        ? translate('Download {version} ({size})', { version: update.release.version, size: releaseSize })
        : translate('Download {version}', { version: update.release.version })
      return { kind: 'download', label, disabled: false }
    }
    return { kind: 'check', label: translate('Check for updates'), disabled: false }
  })()

  return {
    pct,
    statusLabel,
    statusTone,
    releaseSize,
    writtenLabel,
    totalLabel,
    shortSha,
    showSha,
    primaryAction,
  }
}

export async function selectUpdateChannel(
  current: UpdateChannel,
  next: UpdateChannel,
  deps: {
    savingRef: { current: boolean }
    setSavingChannel: (saving: boolean) => void
    setChannelError: (error: string) => void
    saveUpdateChannel: (channel: UpdateChannel) => Promise<{ ok: boolean }>
    check: () => void | Promise<unknown>
  },
  translate: TranslateFn,
): Promise<boolean> {
  if (deps.savingRef.current || next === current) return false
  deps.savingRef.current = true
  deps.setSavingChannel(true)
  deps.setChannelError('')
  try {
    const res = await deps.saveUpdateChannel(next)
    if (res.ok) {
      void deps.check()
      return true
    }
    deps.setChannelError(translate('Could not save. Try again.'))
    return false
  } catch {
    deps.setChannelError(translate('Could not save. Try again.'))
    return false
  } finally {
    deps.savingRef.current = false
    deps.setSavingChannel(false)
  }
}

export async function commitUpdateMirror(
  draft: string,
  deps: {
    savingRef: { current: boolean }
    setSavingMirror?: (saving: boolean) => void
    setMirrorError: (error: string | null) => void
    saveUpdateMirror: (mirror: string) => Promise<{ ok: boolean; value?: string | null }>
    setMirror: (mirror: string) => void
    setMirrorDraft: (draft: string) => void
    setEditingMirror: (editing: boolean) => void
    check: () => void | Promise<unknown>
  },
  translate: TranslateFn,
): Promise<boolean> {
  if (deps.savingRef.current) return false
  deps.savingRef.current = true
  deps.setSavingMirror?.(true)
  deps.setMirrorError(null)
  try {
    let res: { ok: boolean; value?: string | null }
    try {
      res = await deps.saveUpdateMirror(draft)
    } catch {
      deps.setMirrorError(translate('Could not save. Try again.'))
      return false
    }
    if (!res.ok) {
      deps.setMirrorError(translate('Mirror address must start with https://'))
      return false
    }
    const normalized = res.value ?? ''
    deps.setMirror(normalized)
    deps.setMirrorDraft(normalized)
    deps.setEditingMirror(false)
    void deps.check()
    return true
  } finally {
    deps.savingRef.current = false
    deps.setSavingMirror?.(false)
  }
}

export async function clearUpdateMirror(
  deps: {
    savingRef: { current: boolean }
    setSavingMirror?: (saving: boolean) => void
    setMirrorError: (error: string | null) => void
    saveUpdateMirror: (mirror: string) => Promise<unknown>
    setMirror: (mirror: string) => void
    setMirrorDraft: (draft: string) => void
    setEditingMirror: (editing: boolean) => void
    check: () => void | Promise<unknown>
  },
  translate: TranslateFn,
): Promise<boolean> {
  if (deps.savingRef.current) return false
  deps.savingRef.current = true
  deps.setSavingMirror?.(true)
  deps.setMirrorError(null)
  try {
    try {
      await deps.saveUpdateMirror('')
    } catch {
      deps.setMirrorError(translate('Could not save. Try again.'))
      return false
    }
    deps.setMirror('')
    deps.setMirrorDraft('')
    deps.setEditingMirror(false)
    void deps.check()
    return true
  } finally {
    deps.savingRef.current = false
    deps.setSavingMirror?.(false)
  }
}
