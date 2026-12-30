import type { BackgroundDeliveryMode } from '../team/notifications.ts'
import type { BackgroundStatus, IosNotificationPermission, UnifiedPushDistributor } from '../team/notifications-native.ts'
import type { TranslateFn } from '../ui/i18n.ts'

export type { TranslateFn }

export interface PermissionRequestState {
  isAndroid: boolean
  isIos: boolean
  androidSdk: number
  granted: boolean | undefined
  iosPerm: IosNotificationPermission | null
  computerName: string | undefined
}

export interface PermissionRequestDeps {
  requestAndroidPostNotifications: () => Promise<string | null>
  grantedResult: string
  neverAskAgainResult: string
  setGranted: (granted: boolean) => void
  applyBackgroundDeliveryPrefs: (computerName?: string) => Promise<unknown>
  refreshStatus: (syncIfGranted: boolean, freshLive: boolean) => void
  openNotificationChannelSettings: (channel: null) => Promise<boolean>
  openSystemSettings: () => Promise<unknown>
  requestIosNotificationPermission: () => Promise<unknown>
}

export async function requestOrOpenNotificationPermission(
  state: PermissionRequestState,
  deps: PermissionRequestDeps,
): Promise<'android-granted' | 'android-never-ask-again' | 'android-denied' | 'android-channel-settings' | 'ios-requested' | 'ios-settings' | 'noop'> {
  if (state.isAndroid) {
    const openChannelOrSystemSettings = async () => {
      const opened = await deps.openNotificationChannelSettings(null).catch(() => false)
      if (!opened) {
        await deps.openSystemSettings().catch(() => {})
      }
    }
    if (state.androidSdk >= 33 && state.granted !== true) {
      const result = await deps.requestAndroidPostNotifications().catch(() => null)
      if (result === deps.grantedResult) {
        deps.setGranted(true)
        await deps.applyBackgroundDeliveryPrefs(state.computerName)
        deps.refreshStatus(false, true)
        return 'android-granted'
      }
      if (result === deps.neverAskAgainResult) {
        await openChannelOrSystemSettings()
        return 'android-never-ask-again'
      }
      deps.refreshStatus(false, true)
      return 'android-denied'
    }
    await openChannelOrSystemSettings()
    return 'android-channel-settings'
  }
  if (state.isIos) {
    if (state.iosPerm === 'undetermined') {
      await deps.requestIosNotificationPermission()
      deps.refreshStatus(false, true)
      return 'ios-requested'
    }
    await deps.openSystemSettings().catch(() => {})
    return 'ios-settings'
  }
  return 'noop'
}

export function evaluateAndroidRefreshSync(
  syncIfGranted: boolean,
  prevAllowed: boolean | undefined,
  nextGranted: boolean | undefined,
  notificationsEnabled: boolean | undefined,
): { nowAllowed: boolean; shouldSync: boolean; nextPrevAllowed: boolean | undefined } {
  const nowAllowed = nextGranted === true && notificationsEnabled !== false
  const shouldSync = syncIfGranted && prevAllowed === false && nowAllowed
  const nextPrevAllowed = nextGranted !== undefined ? nowAllowed : prevAllowed
  return { nowAllowed, shouldSync, nextPrevAllowed }
}

export async function selectBackgroundDeliveryMode(
  mode: BackgroundDeliveryMode,
  state: { granted: boolean | undefined; notificationsEnabled: boolean | undefined },
  deps: {
    requestOrOpenPermission: () => Promise<unknown>
    updatePref: (patch: Record<string, string>, syncBg?: boolean) => Promise<unknown>
  },
): Promise<void> {
  if ((mode === 'periodic' || mode === 'instant') && (state.granted === false || state.notificationsEnabled === false)) {
    await deps.requestOrOpenPermission()
  }
  await deps.updatePref({ notifyBgMode: mode }, true)
}

export interface UnifiedPushView {
  distributors: UnifiedPushDistributor[]
  activeDist: UnifiedPushDistributor | undefined
  pushSupportedByHost: boolean
  upSynced: boolean
  statusText: string
  statusTone: 'ok' | 'danger' | 'muted'
  canPickDistributor: boolean
  showUpdateHostNote: boolean
}

export function deriveUnifiedPushView(
  input: {
    bgStatus: BackgroundStatus | null
    online: boolean
    hostCapabilities: string[] | undefined
    hostSyncState: string
  },
  translate: TranslateFn,
): UnifiedPushView {
  const distributors = input.bgStatus?.unifiedPushDistributors ?? []
  const activeDist = distributors.find(d => d.packageName === input.bgStatus?.unifiedPushDistributor)
  const pushSupportedByHost = input.hostCapabilities?.includes('push-register') === true
  const upSynced = Boolean(input.bgStatus?.unifiedPushEndpoint) && input.online && pushSupportedByHost && input.hostSyncState === 'synced'

  const statusText = input.bgStatus?.unifiedPushEndpoint
    ? (input.hostSyncState === 'failed'
        ? translate('Failed')
        : upSynced
          ? (activeDist?.label ?? translate('Active'))
          : translate('Pending sync'))
    : input.bgStatus?.unifiedPushError
      ? translate('Failed')
      : input.bgStatus?.unifiedPushDistributor
        ? translate('Connecting…')
        : distributors.length === 0
          ? translate('Not installed')
          : translate('Off')

  const isFailed = input.bgStatus?.unifiedPushEndpoint
    ? input.hostSyncState === 'failed'
    : Boolean(input.bgStatus?.unifiedPushError)

  const statusTone: 'ok' | 'danger' | 'muted' = upSynced
    ? 'ok'
    : isFailed
      ? 'danger'
      : 'muted'

  return {
    distributors,
    activeDist,
    pushSupportedByHost,
    upSynced,
    statusText,
    statusTone,
    canPickDistributor: distributors.length > 0 || Boolean(input.bgStatus?.unifiedPushDistributor),
    showUpdateHostNote: !pushSupportedByHost && Boolean(input.bgStatus?.unifiedPushEndpoint),
  }
}
