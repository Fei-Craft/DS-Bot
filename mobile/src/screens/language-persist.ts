import { writePrefs } from '../store.ts'
import { getLang, getLangLoadError, t, type LangPref } from '../ui/i18n.ts'

export interface LanguageError {
  id: LangPref
  message: string
}

let persistError: LanguageError | null = null
let persistSeq = 0
const persistErrorListeners = new Set<() => void>()

export function extractErrorDetail(err: unknown): string {
  return err instanceof Error ? err.message.trim() : typeof err === 'string' ? err.trim() : ''
}

function setPersistError(next: LanguageError | null): void {
  if (persistError === next) return
  persistError = next
  persistErrorListeners.forEach(listener => listener())
}

export function onPersistErrorChange(listener: () => void): () => void {
  persistErrorListeners.add(listener)
  return () => { persistErrorListeners.delete(listener) }
}

export function readPersistError(): LanguageError | null {
  return persistError !== null && persistError.id === getLang() ? persistError : null
}

export function readLoadError(): LanguageError | null {
  const err = getLangLoadError()
  return err ? { id: err.pref, message: err.message || t('Something went wrong') } : null
}

export function readLanguageError(): LanguageError | null {
  return readPersistError() ?? readLoadError()
}

export function persistLanguagePref(next: LangPref): Promise<boolean> {
  const seq = ++persistSeq
  setPersistError(null)
  return writePrefs({ lang: next }).then(
    () => {
      if (persistSeq === seq && persistError !== null) {
        setPersistError(null)
      }
      return persistSeq === seq
    },
    (err: unknown) => {
      if (persistSeq !== seq) return false
      const detail = extractErrorDetail(err)
      setPersistError({ id: next, message: detail || t('Something went wrong') })
      return false
    },
  )
}
