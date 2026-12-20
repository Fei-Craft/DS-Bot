import { useFocusEffect } from '@react-navigation/native'
import { useCallback, useRef, useState } from 'react'
import { DeviceEventEmitter, NativeModules, PermissionsAndroid, Platform } from 'react-native'
import { runDictation, type DictationError } from './dictation.ts'

type NativeSpeech = {
  isAvailable(): Promise<boolean>
  start(requestId: string): Promise<string | null>
  stop(): void
  cancel(): void
}

type DictationState = 'idle' | 'requesting' | 'starting' | 'listening' | 'finishing' | DictationError

let nextRequestId = 0

export function useDictation(onTranscript: (text: string) => void) {
  const speech = Platform.OS === 'android' ? NativeModules.DsBotSpeech as NativeSpeech | undefined : undefined
  const [state, setState] = useState<DictationState>('idle')
  const active = useRef<AbortController | null>(null)

  const cancel = useCallback(() => {
    if (active.current !== null) {
      active.current.abort()
      speech?.cancel()
      active.current = null
    }
    setState('idle')
  }, [speech])

  useFocusEffect(useCallback(() => cancel, [cancel]))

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
      transcribe: async () => {
        if (speech === undefined) return null
        setState('starting')
        const requestId = String(++nextRequestId)
        const ready = DeviceEventEmitter.addListener('DsBotSpeechReady', (id: string) => {
          if (id !== requestId || active.current !== request) return
          setState(current => current === 'starting' ? 'listening' : current)
        })
        try {
          return await speech.start(requestId)
        } finally {
          ready.remove()
        }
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
