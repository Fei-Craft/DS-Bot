import { useEffect, useRef, useState } from 'react'
import { NativeModules, PermissionsAndroid, Platform } from 'react-native'
import { runDictation, type DictationError } from './dictation.ts'

type NativeSpeech = {
  isAvailable(): Promise<boolean>
  start(): Promise<string | null>
  stop(): void
  cancel(): void
}

type DictationState = 'idle' | 'requesting' | 'listening' | 'finishing' | DictationError

export function useDictation(onTranscript: (text: string) => void) {
  const speech = Platform.OS === 'android' ? NativeModules.DsBotSpeech as NativeSpeech | undefined : undefined
  const [state, setState] = useState<DictationState>('idle')
  const active = useRef<AbortController | null>(null)

  useEffect(() => () => {
    if (active.current === null) return
    active.current.abort()
    speech?.cancel()
    active.current = null
  }, [speech])

  const cancel = () => {
    if (active.current !== null) {
      active.current.abort()
      speech?.cancel()
      active.current = null
    }
    setState('idle')
  }

  const toggle = async () => {
    if (active.current !== null) {
      if (state === 'listening') {
        setState('finishing')
        speech?.stop()
      }
      return
    }
    if (Platform.OS !== 'android') return
    const request = new AbortController()
    active.current = request
    setState('requesting')
    const outcome = await runDictation({
      isAvailable: () => speech?.isAvailable() ?? Promise.resolve(false),
      requestPermission: () => PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO),
      transcribe: () => {
        setState('listening')
        return speech?.start() ?? Promise.resolve(null)
      },
      signal: request.signal,
    })
    if (active.current !== request) return
    active.current = null
    if (outcome.kind === 'transcript') {
      onTranscript(outcome.text)
      setState('idle')
    } else {
      setState(outcome.kind === 'cancelled' ? 'idle' : outcome.kind)
    }
  }

  return { state, toggle, cancel, isActive: () => active.current !== null }
}
