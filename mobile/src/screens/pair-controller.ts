import type { PairingOffer } from '../../../link/src/index.ts'
import type { PhoneIdentity, SavedComputer } from '../store.ts'
import type { PendingCloudSignIn, StoredCloudSession } from '../team/cloud-auth.ts'

export interface PairAttemptDeps {
  isWeb: boolean
  identity: PhoneIdentity
  parseWebPairingInput: (uri: string) => PairingOffer
  parsePhonePairingInput: (uri: string) => PairingOffer
  isDshComputer?: (offer: PairingOffer) => boolean
  openLink: (offer: PairingOffer, identity: PhoneIdentity, code?: string) => Promise<{ close: () => Promise<void> }>
  addComputer: (offer: PairingOffer) => Promise<SavedComputer>
  isAccountAuthError: (failure: unknown) => boolean
  fetchRelayAuthInfo: (server: string) => Promise<{ authIssuer?: string | null }>
  errorText: (failure: unknown) => string
  getCurrentLink: () => string
  setLink: (uri: string) => void
  setLastOffer: (uri: string | null) => void
  setNeedsSignIn: (value: boolean) => void
  setDshServer?: (server: string) => void
  setDshNeedsSignIn?: (value: boolean) => void
  setAuthIssuer: (issuer: string) => void
  isStale?: () => boolean
  setError: (error: string | null) => void
  onPaired: (computer: SavedComputer) => void
}

export async function executePairAttempt(uri: string, deps: PairAttemptDeps): Promise<'paired' | 'needs-sign-in' | 'error'> {
  deps.setError(null)
  let parsedServer: string | undefined
  let parsedIsDsh = false
  try {
    const parsedOffer = deps.isWeb ? deps.parseWebPairingInput(uri) : deps.parsePhonePairingInput(uri)
    parsedServer = parsedOffer.server
    parsedIsDsh = deps.isDshComputer?.(parsedOffer) ?? false
    deps.setLastOffer(uri)
    if (parsedIsDsh) deps.setDshServer?.(parsedOffer.server)
    const client = await deps.openLink(parsedOffer, deps.identity, parsedOffer.code)
    await client.close()
    deps.setNeedsSignIn(false)
    deps.setDshNeedsSignIn?.(false)
    deps.onPaired(await deps.addComputer(parsedOffer))
    return 'paired'
  } catch (failure) {
    if (deps.isAccountAuthError(failure)) {
      deps.setLastOffer(uri)
      if (deps.getCurrentLink().trim() === '') deps.setLink(uri)
      const failureDshServer = typeof (failure as { dshServer?: unknown })?.dshServer === 'string'
        ? (failure as { dshServer: string }).dshServer
        : (parsedIsDsh ? parsedServer : undefined)
      if (failureDshServer) {
        deps.setDshServer?.(failureDshServer)
        deps.setDshNeedsSignIn?.(true)
        deps.setNeedsSignIn(false)
      } else {
        deps.setDshNeedsSignIn?.(false)
        deps.setNeedsSignIn(true)
        if (parsedServer) {
          void deps.fetchRelayAuthInfo(parsedServer).then(info => {
            if (deps.isStale?.()) return
            if (info.authIssuer) deps.setAuthIssuer(info.authIssuer)
          }).catch(() => {})
        }
      }
      deps.setError(deps.errorText(failure))
      return 'needs-sign-in'
    }
    deps.setError(deps.errorText(failure))
    return 'error'
  }
}

export interface CloudAuthReloadInput {
  nextSession: StoredCloudSession | null
  nextPending: PendingCloudSignIn | null
  authError: string | null
  needsSignIn: boolean
  currentLink: string
  lastOffer: string | null
}

export interface CloudAuthReloadDeps {
  translate: (key: string) => string
  setCloudSession: (session: StoredCloudSession | null) => void
  setPendingSignIn: (pending: PendingCloudSignIn | null) => void
  setAuthIssuer: (issuer: string) => void
  setLastOffer: (offer: string | null) => void
  setNeedsSignIn: (value: boolean) => void
  setError: (error: string | null) => void
  retryPair: (uri: string) => void
}

export function applyCloudAuthReload(input: CloudAuthReloadInput, deps: CloudAuthReloadDeps): void {
  deps.setCloudSession(input.nextSession)
  deps.setPendingSignIn(input.nextSession ? null : input.nextPending)
  if (!input.nextSession && input.nextPending) {
    deps.setAuthIssuer(input.nextPending.issuer)
    if (input.nextPending.pendingOffer && input.lastOffer === null) {
      deps.setLastOffer(input.nextPending.pendingOffer)
    }
  }
  if (input.authError) {
    deps.setError(deps.translate(input.authError))
  } else if (input.nextSession && input.needsSignIn) {
    deps.setNeedsSignIn(false)
    deps.setError(null)
    const pendingUri = input.currentLink.trim() || input.lastOffer || ''
    if (pendingUri !== '') deps.retryPair(pendingUri)
  }
}

export function resolvePendingSignInOffer(
  pendingOffer: string | null,
  currentLink: string,
  lastOffer: string | null,
): string {
  return pendingOffer || currentLink.trim() || lastOffer || ''
}
