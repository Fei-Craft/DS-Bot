// Desktop-only retryable lazy wrapper for composer-dictation.js: renders the exact
// idle `.bt-mic` button synchronously on cold start and loads the dictation runtime
// only on the first click, with cache-busting retry on transient chunk load failure.
import { createElement as h, useEffect, useRef, useState } from 'react'
import { MicIcon } from '../../../../ds-bot/src/client/icons.js'
import { t } from '../../../../ds-bot/src/client/i18n.js'
import { createChunkLoader } from '../retryable-lazy.js'

const keepComposerFocus = event => event.preventDefault()

const loadComposerDictationChunk = createChunkLoader(
  () => import('../../../../ds-bot/src/client/composer-dictation.js'),
  /\/composer-dictation(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

let cachedMod = null
let inflightMod = null
let loadAttempt = 0
let autoStartSeq = 0

function loadComposerDictation() {
  if (cachedMod !== null) return Promise.resolve(cachedMod)
  if (inflightMod === null) {
    const attempt = loadAttempt
    inflightMod = loadComposerDictationChunk(attempt)
      .then((mod) => {
        cachedMod = mod
        return mod
      })
      .catch((err) => {
        loadAttempt = attempt + 1
        throw err
      })
      .finally(() => {
        inflightMod = null
      })
  }
  return inflightMod
}

export const speechApi = undefined
export const spacedDictation = undefined
export const useDictation = undefined

export function ComposerDictation(props) {
  const [mod, setMod] = useState(() => cachedMod)
  const [loading, setLoading] = useState(false)
  const [autoStartToken, setAutoStartToken] = useState(0)
  const mountedRef = useRef(true)
  const cancelledRef = useRef(false)
  const disabledRef = useRef(Boolean(props.disabled))
  disabledRef.current = Boolean(props.disabled)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  if (mod === null && props.controlRef) {
    props.controlRef.current = {
      stopOrCancelForVoiceChat: () => {
        cancelledRef.current = true
      },
    }
  }

  if (mod !== null) {
    return h(mod.ComposerDictation, { ...props, autoStartToken })
  }

  const handleClick = () => {
    if (loading || props.disabled) return
    cancelledRef.current = false
    setLoading(true)
    void loadComposerDictation().then((loaded) => {
      if (!mountedRef.current) return
      setLoading(false)
      if (!cancelledRef.current && !disabledRef.current) setAutoStartToken(++autoStartSeq)
      setMod(loaded)
    }).catch(() => {
      if (!mountedRef.current) return
      setLoading(false)
      props.actions?.notice?.(t("Couldn't start dictation"), { tone: 'warn' })
    })
  }

  return h('button', {
    ref: props.voiceChat ? undefined : props.composerRoot,
    type: 'button',
    className: 'bt-mic',
    'aria-label': loading ? t('Transcribing…') : t('Dictate'),
    'aria-pressed': false,
    title: loading ? t('Transcribing…') : t('Dictate'),
    'aria-busy': loading || undefined,
    disabled: props.disabled || loading,
    onMouseDown: keepComposerFocus,
    onClick: handleClick,
  }, h(MicIcon))
}
