import { useCallback, useEffect, useId, useRef, useSyncExternalStore } from 'react'
import { Alert, Platform } from 'react-native'
import { useTeam } from '../team/context.tsx'
import { useActionFeedback } from './action-feedback.tsx'
import {
  createAsyncActionController,
  type AsyncActionController,
  type AsyncActionResult,
  type AsyncActionRunOptions,
} from './async-action-core.ts'
import { t } from './i18n.ts'

export { isUnlockCanceledError, normalizeActionError, type AsyncActionResult, type AsyncActionRunOptions } from './async-action-core.ts'

function fallbackUnmountedAlert(message: string) {
  if (Platform.OS === 'web') {
    if (typeof window !== 'undefined' && typeof window.alert === 'function') {
      window.alert(`${t('Not saved')}\n\n${message}`)
    }
    return
  }
  Alert.alert(t('Not saved'), message)
}

/**
 * Binds a single-lane async action controller (`busy`, `error`, `retry`, and
 * shared feedback toast ownership). Call `useAsyncAction()` once per
 * independent mutation/load lane so unrelated concurrent actions do not clear
 * or supersede each other's error state.
 */
export function useAsyncAction(defaultOptions?: AsyncActionRunOptions) {
  const { call } = useTeam()
  const feedback = useActionFeedback()
  const feedbackStore = feedback?.store ?? null
  const ownerId = useId()
  const controllerRef = useRef<AsyncActionController | null>(null)
  const storeRef = useRef(feedbackStore)
  const defaultsRef = useRef(defaultOptions)
  defaultsRef.current = defaultOptions

  if (controllerRef.current === null || storeRef.current !== feedbackStore) {
    storeRef.current = feedbackStore
    controllerRef.current = createAsyncActionController({
      ownerId,
      feedback: storeRef.current,
      defaultFallback: () => t('Something went wrong'),
      translateError: (message) => t(message),
      onUnmountedError: fallbackUnmountedAlert,
    })
  }
  const controller = controllerRef.current

  useEffect(() => {
    controller.activate()
    return () => {
      controller.dispose()
    }
  }, [controller])

  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState)

  const execute = useCallback(
    <T,>(
      task: () => Promise<T>,
      options?: AsyncActionRunOptions,
      onSuccess?: (value: T) => void,
    ): Promise<AsyncActionResult<T>> =>
      controller.execute(task, { ...defaultsRef.current, ...options }, onSuccess),
    [controller],
  )

  const run = useCallback(
    async (
      name: string,
      body?: Record<string, unknown>,
      done?: (value: unknown) => void,
      options?: AsyncActionRunOptions,
    ): Promise<AsyncActionResult<unknown>> => controller.execute(
      () => call(name, body),
      { dedupe: false, ...defaultsRef.current, ...options },
      done,
    ),
    [call, controller],
  )

  const once = useCallback(
    async (
      name: string,
      body?: Record<string, unknown>,
      done?: (value: unknown) => void,
      options?: AsyncActionRunOptions,
    ): Promise<AsyncActionResult<unknown>> => controller.execute(
      () => call(name, body),
      { dedupe: true, ...defaultsRef.current, ...options },
      done,
    ),
    [call, controller],
  )

  return {
    run,
    once,
    execute,
    retry: controller.retry,
    clearError: controller.clearError,
    reset: controller.reset,
    busy: state.busy,
    error: state.error,
    canRetry: state.canRetry,
  }
}
