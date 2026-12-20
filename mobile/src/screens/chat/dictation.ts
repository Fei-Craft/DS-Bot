export type DictationPermission = 'granted' | 'denied' | 'never_ask_again'
export type DictationError = 'permission-denied' | 'permission-blocked' | 'unavailable' | 'no-speech' | 'failed'
export type DictationOutcome =
  | { kind: 'transcript'; text: string }
  | { kind: DictationError | 'cancelled' }

export function appendTranscript(draft: string, transcript: string): string {
  const spoken = transcript.trim()
  if (spoken === '') return draft
  return draft + (draft === '' || /\s$/.test(draft) ? '' : ' ') + spoken
}

export async function runDictation({
  isAvailable,
  requestPermission,
  transcribe,
  signal,
}: {
  isAvailable: () => Promise<boolean>
  requestPermission: () => Promise<DictationPermission>
  transcribe: () => Promise<string | null>
  signal: AbortSignal
}): Promise<DictationOutcome> {
  try {
    const available = await isAvailable()
    if (signal.aborted) return { kind: 'cancelled' }
    if (!available) return { kind: 'unavailable' }
    const permission = await requestPermission()
    if (signal.aborted) return { kind: 'cancelled' }
    if (permission !== 'granted') {
      return { kind: permission === 'never_ask_again' ? 'permission-blocked' : 'permission-denied' }
    }
    const result = await transcribe()
    if (signal.aborted || result === null) return { kind: 'cancelled' }
    const text = result.trim()
    return text === '' ? { kind: 'no-speech' } : { kind: 'transcript', text }
  } catch (error) {
    if (signal.aborted) return { kind: 'cancelled' }
    const code = (error as { code?: unknown } | null)?.code
    if (code === 'permission-denied' || code === 'unavailable' || code === 'no-speech') return { kind: code }
    return { kind: 'failed' }
  }
}
