import { useCallback, useEffect, useId, useRef, useSyncExternalStore } from 'react'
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

export function useAsyncAction() {
  const { call } = useTeam()
  const feedback = useActionFeedback()
  const feedbackStore = feedback?.store ?? null
  const ownerId = useId()
  const controllerRef = useRef<AsyncActionController | null>(null)
  const storeRef = useRef(feedbackStore)

  if (controllerRef.current === null || storeRef.current !== feedbackStore) {
    storeRef.current = feedbackStore
    controllerRef.current = createAsyncActionController({
      ownerId,
      feedback: storeRef.current,
      defaultFallback: () => t('Something went wrong'),
    })
  }
  const controller = controllerRef.current

  useEffect(() => () => {
    feedbackStore?.dismissByOwner(ownerId)
  }, [feedbackStore, ownerId])

  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState)

  const execute = useCallback(
    <T,>(task: () => Promise<T>, options?: AsyncActionRunOptions): Promise<AsyncActionResult<T>> =>
      controller.execute(task, options),
    [controller],
  )

  const run = useCallback(
    async (
      name: string,
      body?: Record<string, unknown>,
      done?: (value: unknown) => void,
      options?: AsyncActionRunOptions,
    ): Promise<AsyncActionResult<unknown>> => {
      const result = await controller.execute(
        async () => {
          const value = await call(name, body)
          done?.(value)
          return value
        },
        { dedupe: false, ...options },
      )
      return result
    },
    [call, controller],
  )

  const once = useCallback(
    async (
      name: string,
      body?: Record<string, unknown>,
      done?: (value: unknown) => void,
      options?: AsyncActionRunOptions,
    ): Promise<AsyncActionResult<unknown>> => {
      const result = await controller.execute(
        async () => {
          const value = await call(name, body)
          done?.(value)
          return value
        },
        { dedupe: true, ...options },
      )
      return result
    },
    [call, controller],
  )

  return {
    run,
    once,
    execute,
    retry: controller.retry,
    clearError: controller.clearError,
    busy: state.busy,
    error: state.error,
    canRetry: state.canRetry,
  }
}
