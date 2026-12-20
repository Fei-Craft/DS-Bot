import { useFocusEffect } from '@react-navigation/native'
import { useCallback, useEffect, useRef, useState } from 'react'
import { DeviceEventEmitter, NativeModules, PermissionsAndroid, Platform } from 'react-native'
import { createDictationController, type DictationController, type DictationState } from './dictation.ts'

type NativeSpeech = {
  isAvailable(): Promise<boolean>
  start(requestId: string): Promise<string | null>
  stop(): void
  cancel(): void
}

export function useDictation(onTranscript: (text: string) => void) {
  const [state, setState] = useState<DictationState>('idle')
  const onTranscriptRef = useRef(onTranscript)
  onTranscriptRef.current = onTranscript
  const mountedRef = useRef(true)

  const controllerRef = useRef<DictationController | null>(null)
  if (controllerRef.current === null) {
    const nativeSpeech = Platform.OS === 'android'
      ? NativeModules.DsBotSpeech as NativeSpeech | undefined
      : undefined
    controllerRef.current = createDictationController({
      enabled: Platform.OS === 'android',
      speech: nativeSpeech === undefined ? undefined : {
        isAvailable: () => nativeSpeech.isAvailable(),
        start: (requestId: string) => nativeSpeech.start(requestId),
        stop: () => nativeSpeech.stop(),
        cancel: () => nativeSpeech.cancel(),
        onReady: (listener: (requestId: string) => void) => {
          const ready = DeviceEventEmitter.addListener('DsBotSpeechReady', listener)
          return () => ready.remove()
        },
      },
      requestPermission: () => PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO),
      onTranscript: (text: string) => onTranscriptRef.current(text),
      onStateChange: (next: DictationState) => {
        if (mountedRef.current) setState(next)
      },
    })
  }
  const controller = controllerRef.current

  const cancel = useCallback(() => {
    controller.cancel()
  }, [controller])

  const toggle = useCallback(() => controller.toggle(), [controller])
  const isActive = useCallback(() => controller.isActive(), [controller])

  useFocusEffect(useCallback(() => cancel, [cancel]))
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      controller.cancel()
    }
  }, [controller])

  return { state, toggle, cancel, isActive }
}
