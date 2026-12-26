// The question on screen, if any. A plain store: whoever asks (a page, a menu) has no
// need to hold the panel that shows it.
export interface ConfirmRequest { title: string; action: string; message?: string; onConfirm: () => void }

let host: ((request: ConfirmRequest) => void) | null = null

/** Shows the question in the mounted host; false when none is mounted. */
export function askConfirm(request: ConfirmRequest): boolean {
  if (host === null) return false
  host(request)
  return true
}

export function hostConfirm(show: (request: ConfirmRequest) => void): () => void {
  host = show
  return () => { if (host === show) host = null }
}
