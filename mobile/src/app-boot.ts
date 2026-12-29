import type { SavedComputer } from './store.ts'
import type { OpenChatLink } from './team/notifications.ts'

export interface AndroidAppStateDeps {
  stopHeadlessKeepalive: () => void
  stopBackgroundSync: () => void
  setNativeUiState: (mounted: boolean, foreground: boolean) => Promise<unknown>
}

export function isForegroundAppState(state: string | null | undefined): boolean {
  return state !== 'background' && state !== 'inactive'
}

export function syncAndroidAppState(
  state: string | null | undefined,
  deps: AndroidAppStateDeps,
): Promise<unknown> {
  const foreground = isForegroundAppState(state)
  if (foreground) {
    deps.stopHeadlessKeepalive()
    deps.stopBackgroundSync()
  }
  return deps.setNativeUiState(true, foreground).catch(() => {})
}

export type BootDeepLinkResult =
  | { handled: false }
  | { handled: true; kind: 'pair'; offer: string }
  | { handled: true; kind: 'auth'; pendingOffer?: string }
  | { handled: true; kind: 'open-chat'; target: OpenChatLink; computer?: SavedComputer; switchedHost: boolean }

export interface BootDeepLinkDeps<TAuthCb = unknown> {
  demo: boolean
  parseMobileAuthCallbackUrl: (url: string) => TAuthCb | null
  completeCloudSignIn: (cb: TAuthCb, options: { isWeb: boolean }) => Promise<{ ok: boolean; pendingOffer?: string | null }>
  parseOpenChatUrl: (url?: string | null) => OpenChatLink | null
  listComputers: () => Promise<{ computers: SavedComputer[] }>
  setActiveComputer: (hostDeviceId: string) => Promise<void>
}

export async function resolveBootDeepLink<TAuthCb>(
  url: string | null | undefined,
  deps: BootDeepLinkDeps<TAuthCb>,
): Promise<BootDeepLinkResult> {
  if (!url) return { handled: false }
  if (url.startsWith('dsbot://pair')) {
    return { handled: true, kind: 'pair', offer: url }
  }
  const authCb = deps.parseMobileAuthCallbackUrl(url)
  if (authCb !== null) {
    const finished = await deps.completeCloudSignIn(authCb, { isWeb: false }).catch(() => null)
    return {
      handled: true,
      kind: 'auth',
      ...(finished?.ok && finished.pendingOffer ? { pendingOffer: finished.pendingOffer } : {}),
    }
  }
  const target = deps.parseOpenChatUrl(url)
  if (target === null) return { handled: false }
  if (!deps.demo && target.hostId) {
    const { computers } = await deps.listComputers()
    const matched = computers.find(item => item.hostDeviceId === target.hostId)
    if (matched === undefined) {
      if (target.kind !== 'needs') return { handled: false }
      return { handled: true, kind: 'open-chat', target: { kind: 'needs' }, switchedHost: false }
    }
    await deps.setActiveComputer(matched.hostDeviceId)
    return { handled: true, kind: 'open-chat', target, computer: matched, switchedHost: true }
  }
  return { handled: true, kind: 'open-chat', target, switchedHost: false }
}

export function didBootDeepLinkSelectComputer(result: BootDeepLinkResult): boolean {
  return result.handled && result.kind === 'open-chat' && result.switchedHost
}

export interface ReleaseNotesGateInput {
  demo: boolean
  hasIdentity: boolean
  hadExistingIdentity: boolean | null
  computer: SavedComputer | null | undefined
  adding: boolean
  lang: string | undefined
  seenReady: boolean
}

export function isReleaseNotesShellReady(input: ReleaseNotesGateInput): boolean {
  return !input.demo
    && input.hasIdentity
    && input.hadExistingIdentity !== null
    && input.computer !== null
    && input.computer !== undefined
    && !input.adding
    && input.lang !== undefined
    && input.seenReady
}

export interface ReleaseNotesCheckDeps {
  checkMobileReleaseNotes: (params: { currentVersion: string; hadExistingIdentity: boolean }) => Promise<{ show: boolean; current: string | null }>
  openMobileReleaseNotes: (params: { mode: 'auto'; current: string | null }) => void
  isActive: () => boolean
  onSettled?: () => void
}

export async function runReleaseNotesCheck(
  params: { currentVersion: string; hadExistingIdentity: boolean },
  deps: ReleaseNotesCheckDeps,
): Promise<boolean> {
  try {
    const result = await deps.checkMobileReleaseNotes(params)
    if (deps.isActive() && result.show) {
      deps.openMobileReleaseNotes({ mode: 'auto', current: result.current })
      return true
    }
    return false
  } catch {
    return false
  } finally {
    if (deps.isActive()) deps.onSettled?.()
  }
}

export function shouldApplyAndroidBackgroundDelivery(
  platformOs: string,
  demo: boolean,
  computer: SavedComputer | null | undefined,
): boolean {
  return platformOs === 'android' && (demo || computer !== undefined)
}
