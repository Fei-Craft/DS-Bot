import { createElement as h, useEffect, useMemo, useRef, useState } from 'react'
import { t } from './i18n.js'
import { CloseIcon, SearchIcon } from './icons.js'
import {
  GLOBAL_SHORTCUT_DEFS,
  validateGlobalBinding,
} from './global-shortcuts-model.js'
import {
  SHORTCUT_GROUPS,
  bindingsEqual,
  effectiveBinding,
  eventToBinding,
  findConflict,
  formatBindingCaps,
  isCommandAvailable,
  isMacPlatform,
  isReservedZoomKeyEvent,
  mouseButtonCodeOfEvent,
  mouseEventToBinding,
  setShortcutMouseRecorder,
  setShortcutRecording,
  shortcutsForHost,
  shortcutsStore,
} from './shortcuts-model.js'
import { isImeComposing, sendsOnEnter } from './enter-key.js'
import { ESCAPE_PRIORITY, useEscape } from './overlay-hooks.js'

/**
 * Subscribes a React component to a shortcut store using standard state/effect hooks.
 */
export function useShortcutOverrides(store = shortcutsStore) {
  const [overrides, setOverrides] = useState(() => store.getSnapshot())
  useEffect(() => {
    setOverrides(store.getSnapshot())
    return store.subscribe(() => setOverrides(store.getSnapshot()))
  }, [store])
  return overrides
}

const LOCALIZED_CAPS = new Set(['Mouse Back', 'Mouse Forward'])
const displayCap = cap => (LOCALIZED_CAPS.has(cap) ? t(cap) : cap)

/**
 * Renders individual keycaps for a binding or raw label list.
 */
export function KeyCaps({ caps, className = '' }) {
  if (!caps || caps.length === 0) return null
  return h('span', { className: `bt-kbd-group ${className}`.trim() },
    caps.map((cap, index) => h('kbd', { key: `${cap}-${index}`, className: 'bt-kbd' }, displayCap(cap))))
}

function labelForDef(def, classic = false) {
  const key = classic && def.classicLabel ? def.classicLabel : def.label
  return def.labelVars ? t(key, def.labelVars) : t(key)
}

const GLOBAL_PREFIX = 'global:'
const isGlobalRecordId = id => typeof id === 'string' && id.startsWith(GLOBAL_PREFIX)
const stripGlobalPrefix = id => (isGlobalRecordId(id) ? id.slice(GLOBAL_PREFIX.length) : id)

function globalShortcutErrorMessage(reason, shortcutText) {
  if (reason === 'restricted') {
    return t('Could not register {shortcut} — already used by another app or restricted on Wayland', { shortcut: shortcutText })
  }
  if (reason === 'os-conflict') {
    return t('Could not register {shortcut} — already used by another app', { shortcut: shortcutText })
  }
  if (reason === 'invalid') {
    return t('Shortcut {shortcut} is not supported as a global shortcut', { shortcut: shortcutText })
  }
  return t('Could not update global shortcut')
}

export function ShortcutsPage({ roster, actions, surfaceMode = 'bot', Section, Row, store = shortcutsStore, globalShortcuts = globalThis.dsBotApp?.globalShortcuts, resetFilterToken = 0 }) {
  const overrides = useShortcutOverrides(store)
  const mac = isMacPlatform()
  const classic = surfaceMode === 'agent'
  const enterToSend = sendsOnEnter(roster?.prefs)
  const hasSurface = typeof actions?.setSurface === 'function'
  const hasBrowser = typeof actions?.openBrowser === 'function' && roster?.browser !== false
  const hasInbox = !classic && typeof actions?.openInbox === 'function'
  const hasDetails = !classic
  const hasMemory = !classic
  const hasGroupSearch = !classic

  const [query, setQuery] = useState('')
  useEffect(() => { if (resetFilterToken) setQuery('') }, [resetFilterToken])
  const [recordingId, setRecordingId] = useState(null)
  const [notice, setNotice] = useState(null) // { id, kind: 'conflict' | 'error', conflict?, conflictIsGlobal?, binding?, fromReset?, message? }
  const [globalState, setGlobalState] = useState(null)
  const recordingRef = useRef(null)
  recordingRef.current = recordingId
  const noticeRef = useRef(null)
  noticeRef.current = notice
  const overridesRef = useRef(overrides)
  overridesRef.current = overrides
  const globalStateRef = useRef(globalState)
  globalStateRef.current = globalState

  const findGlobalConflict = (binding, excludeGlobalId = null) => {
    if (!globalShortcuts || !binding) return null
    for (const def of GLOBAL_SHORTCUT_DEFS) {
      if (def.id === excludeGlobalId) continue
      const entry = globalStateRef.current?.items?.[def.id]
      const current = entry !== undefined ? entry.binding : def.defaultBinding
      if (current && bindingsEqual(current, binding, mac)) return def
    }
    return null
  }

  const commitGlobalBinding = (rowId, gid, binding, { onSuccess } = {}) => {
    if (typeof globalShortcuts?.set !== 'function') return
    Promise.resolve(globalShortcuts.set(gid, binding)).then((res) => {
      if (!res) return
      if (res.state) setGlobalState(res.state)
      if (res.ok) {
        onSuccess?.()
        return
      }
      const shortcutText = formatBindingCaps(binding, mac).map(displayCap).join(' + ')
      setNotice({
        id: rowId,
        kind: 'error',
        message: globalShortcutErrorMessage(res.reason, shortcutText),
      })
    }).catch(() => {
      const shortcutText = formatBindingCaps(binding, mac).map(displayCap).join(' + ')
      setNotice({
        id: rowId,
        kind: 'error',
        message: globalShortcutErrorMessage('unavailable', shortcutText),
      })
    })
  }

  useEffect(() => {
    if (!globalShortcuts || typeof globalShortcuts.getState !== 'function') {
      setGlobalState(null)
      return undefined
    }
    let alive = true
    if (!recordingRef.current) globalShortcuts.setSuspended?.(false)
    Promise.resolve(globalShortcuts.getState()).then((next) => {
      if (alive && next && typeof next === 'object') setGlobalState(next)
    }).catch(() => {})
    const off = typeof globalShortcuts.onChange === 'function'
      ? globalShortcuts.onChange((next) => {
        if (alive && next && typeof next === 'object') setGlobalState(next)
      })
      : undefined
    return () => {
      alive = false
      if (typeof off === 'function') off()
    }
  }, [globalShortcuts])

  useEffect(() => {
    if (!recordingId) return undefined
    setShortcutRecording(true)
    globalShortcuts?.setSuspended?.(true)
    const applyRecordedBinding = (currentId, binding) => {
      if (!currentId || !binding) return false
      if (isGlobalRecordId(currentId)) {
        const gid = stripGlobalPrefix(currentId)
        const check = validateGlobalBinding(binding, mac)
        if (!check.ok) {
          const shortcutText = formatBindingCaps(binding, mac).map(displayCap).join(' + ')
          const message = check.reason === 'keyboard-only'
            ? t('Use keyboard keys for global shortcuts')
            : check.reason === 'need-modifier'
              ? t('Include a modifier key (or use F1–F12)')
              : check.reason === 'invalid'
                ? globalShortcutErrorMessage('invalid', shortcutText)
                : t('Reserved system shortcut')
          setNotice({ id: currentId, kind: 'error', message })
          return true
        }
        const inAppConflict = findConflict(null, binding, overridesRef.current, mac, 'desktop')
        if (inAppConflict) {
          setNotice({
            id: currentId,
            kind: 'conflict',
            conflict: inAppConflict,
            conflictIsGlobal: false,
            binding,
          })
          return true
        }
        setRecordingId(null)
        setNotice(null)
        commitGlobalBinding(currentId, gid, binding)
        return true
      }
      const globalConflict = findGlobalConflict(binding)
      if (globalConflict) {
        setNotice({
          id: currentId,
          kind: 'conflict',
          conflict: globalConflict,
          conflictIsGlobal: true,
          binding,
        })
        return true
      }
      const result = store.setBinding(currentId, binding)
      if (result.ok) {
        setRecordingId(null)
        setNotice(null)
        return true
      }
      if (result.reason === 'conflict') {
        setNotice({
          id: currentId,
          kind: 'conflict',
          conflict: result.conflict,
          binding,
        })
      } else if (result.reason === 'need-modifier') {
        setNotice({
          id: currentId,
          kind: 'error',
          message: t('Include a modifier key (or use F1–F12)'),
        })
      } else if (result.reason === 'reserved') {
        setNotice({
          id: currentId,
          kind: 'error',
          message: t('Reserved system shortcut'),
        })
      }
      return true
    }
    const offMouseRecorder = setShortcutMouseRecorder(binding => applyRecordedBinding(recordingRef.current, binding))
    const onKeyDown = (event) => {
      if (isImeComposing(event)) return
      const currentId = recordingRef.current
      if (!currentId) return
      // While a conflict resolution prompt is visible, let keyboard users Tab/Enter/Space
      // onto the Cancel / Replace buttons, and let plain Escape dismiss the prompt.
      if (noticeRef.current?.kind === 'conflict' && noticeRef.current.id === currentId) {
        if (event.key === 'Escape' && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
          event.preventDefault()
          event.stopPropagation()
          setNotice(null)
          return
        }
        if (event.key === 'Tab' || event.key === 'Enter' || event.key === ' ') return
      }
      event.preventDefault()
      event.stopPropagation()
      // Plain Escape cancels recording without changing the binding.
      if (event.key === 'Escape' && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
        setRecordingId(null)
        setNotice(null)
        return
      }
      // Plain Backspace or Delete clears (unbinds) the shortcut.
      if ((event.key === 'Backspace' || event.key === 'Delete') && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
        if (isGlobalRecordId(currentId)) {
          const gid = stripGlobalPrefix(currentId)
          setRecordingId(null)
          setNotice(null)
          if (typeof globalShortcuts?.set === 'function') {
            Promise.resolve(globalShortcuts.set(gid, null)).then((res) => {
              if (res?.state) setGlobalState(res.state)
              if (res && !res.ok) {
                setNotice({
                  id: currentId,
                  kind: 'error',
                  message: globalShortcutErrorMessage(res.reason, ''),
                })
              }
            }).catch(() => {
              setNotice({
                id: currentId,
                kind: 'error',
                message: globalShortcutErrorMessage('unavailable', ''),
              })
            })
          }
          return
        }
        store.setBinding(currentId, null)
        setRecordingId(null)
        setNotice(null)
        return
      }
      const binding = eventToBinding(event, mac)
      if (!binding) return // modifier-only press or unsupported Meta on Windows/Linux
      if (isReservedZoomKeyEvent(event, mac)) {
        setNotice({
          id: currentId,
          kind: 'error',
          message: t('Reserved system shortcut'),
        })
        return
      }
      applyRecordedBinding(currentId, binding)
    }
    let lastRecordedMouse = null
    const onMouseDown = (event) => {
      if (mouseButtonCodeOfEvent(event)) {
        event.preventDefault()
        event.stopPropagation()
        lastRecordedMouse = null
        return
      }
      const row = event.target instanceof Element ? event.target.closest('[data-shortcut-row]') : null
      if (row && row.getAttribute('data-shortcut-row') === recordingRef.current) return
      setRecordingId(null)
      setNotice(null)
    }
    const handleMouseSideRecord = (event, kind) => {
      const code = mouseButtonCodeOfEvent(event)
      if (!code) return
      event.preventDefault()
      event.stopPropagation()
      const currentId = recordingRef.current
      if (!currentId) return
      const now = Date.now()
      if (lastRecordedMouse && lastRecordedMouse.code === code && lastRecordedMouse.kind !== kind && (now - lastRecordedMouse.at) <= 200) {
        lastRecordedMouse = null
        return
      }
      lastRecordedMouse = { code, kind, at: now }
      const binding = mouseEventToBinding(event, mac)
      if (!binding) return
      applyRecordedBinding(currentId, binding)
    }
    const onMouseUp = event => handleMouseSideRecord(event, 'mouseup')
    const onAuxClick = event => handleMouseSideRecord(event, 'auxclick')
    const cancelRecordingOnLeave = () => {
      setRecordingId(null)
      setNotice(null)
    }
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        cancelRecordingOnLeave()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('mousedown', onMouseDown, true)
    window.addEventListener('mouseup', onMouseUp, true)
    window.addEventListener('auxclick', onAuxClick, true)
    window.addEventListener('blur', cancelRecordingOnLeave)
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    return () => {
      offMouseRecorder()
      setShortcutRecording(false)
      globalShortcuts?.setSuspended?.(false)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('mousedown', onMouseDown, true)
      window.removeEventListener('mouseup', onMouseUp, true)
      window.removeEventListener('auxclick', onAuxClick, true)
      window.removeEventListener('blur', cancelRecordingOnLeave)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }
  }, [recordingId, mac, store, globalShortcuts])

  useEscape(() => setNotice(null), Boolean(notice && !recordingId), { priority: ESCAPE_PRIORITY.RECORDING })

  const wanted = query.trim().toLowerCase()
  const visibleGlobalDefs = useMemo(() => {
    if (!globalShortcuts) return []
    return GLOBAL_SHORTCUT_DEFS.filter((def) => {
      if (!wanted) return true
      const entry = globalState?.items?.[def.id]
      const binding = entry !== undefined ? entry.binding : def.defaultBinding
      const label = labelForDef(def, classic).toLowerCase()
      const rawLabel = def.label.toLowerCase()
      const rawCaps = formatBindingCaps(binding, mac)
      const caps = rawCaps.join(' ').toLowerCase()
      const localizedCaps = rawCaps.map(displayCap).join(' ').toLowerCase()
      return label.includes(wanted) || rawLabel.includes(wanted) || caps.includes(wanted) || localizedCaps.includes(wanted)
    })
  }, [globalShortcuts, globalState, classic, wanted, mac])

  const visibleDefs = useMemo(() => {
    const capabilities = { hasSurface, hasBrowser, hasInbox, hasDetails, hasMemory, hasGroupSearch }
    return shortcutsForHost('desktop').filter((def) => {
      if (!isCommandAvailable(def, capabilities)) return false
      if (!wanted) return true
      const label = labelForDef(def, classic).toLowerCase()
      const rawLabel = (classic && def.classicLabel ? def.classicLabel : def.label).toLowerCase()
      const rawCaps = formatBindingCaps(effectiveBinding(def.id, overrides), mac)
      const caps = rawCaps.join(' ').toLowerCase()
      const localizedCaps = rawCaps.map(displayCap).join(' ').toLowerCase()
      return label.includes(wanted) || rawLabel.includes(wanted) || caps.includes(wanted) || localizedCaps.includes(wanted)
    })
  }, [hasSurface, hasBrowser, hasInbox, hasDetails, hasMemory, hasGroupSearch, classic, wanted, overrides, mac])

  const grouped = useMemo(() => {
    const byGroup = new Map()
    for (const group of SHORTCUT_GROUPS) byGroup.set(group.id, [])
    for (const def of visibleDefs) {
      byGroup.get(def.group)?.push(def)
    }
    return SHORTCUT_GROUPS
      .map(group => ({ ...group, items: byGroup.get(group.id) ?? [] }))
      .filter(group => group.items.length > 0)
  }, [visibleDefs])

  const hasGlobalCustom = Boolean(globalShortcuts) && GLOBAL_SHORTCUT_DEFS.some((def) => {
    const entry = globalState?.items?.[def.id]
    const binding = entry !== undefined ? entry.binding : def.defaultBinding
    return !bindingsEqual(binding, def.defaultBinding, mac)
  })
  const hasCustom = store.hasCustomizations() || hasGlobalCustom
  const modCap = mac ? '⌘' : 'Ctrl'
  const shiftCap = mac ? '⇧' : 'Shift'
  const fixedRows = useMemo(() => {
    const all = [
      { id: 'fixed:send', label: t('Send message'), caps: enterToSend ? ['Enter'] : [modCap, 'Enter'] },
      { id: 'fixed:newline', label: t('New line'), caps: enterToSend ? [shiftCap, 'Enter'] : ['Enter'] },
      ...(classic ? [] : [{ id: 'fixed:mention', label: t('Mention a Bot'), caps: ['@'] }]),
      { id: 'fixed:commands', label: t('Commands'), caps: ['/'] },
      { id: 'fixed:stop-esc', label: t('Stop generating'), caps: ['Esc', 'Esc'] },
      { id: 'fixed:approval-allow', label: t('Approve focused card'), caps: ['Enter'] },
      { id: 'fixed:approval-reject', label: t('Reject focused card'), caps: ['Esc'] },
      { id: 'fixed:close-active', label: t('Close active tab or overlay'), caps: [modCap, 'W'] },
      { id: 'fixed:escape', label: t('Close dialog or menu'), caps: ['Esc'] },
    ]
    if (!wanted) return all
    return all.filter(row => row.label.toLowerCase().includes(wanted) || row.caps.join(' ').toLowerCase().includes(wanted))
  }, [enterToSend, modCap, shiftCap, classic, wanted])

  const startRecording = (id) => {
    if (recordingId === id) {
      setRecordingId(null)
      setNotice(null)
      return
    }
    setNotice(null)
    setRecordingId(id)
  }

  const resetOne = (id) => {
    setRecordingId(null)
    const def = shortcutsForHost('desktop').find(d => d.id === id)
    const globalConflict = def?.defaultBinding ? findGlobalConflict(def.defaultBinding) : null
    if (globalConflict) {
      setNotice({
        id,
        kind: 'conflict',
        conflict: globalConflict,
        conflictIsGlobal: true,
        binding: def.defaultBinding,
        fromReset: true,
      })
      return
    }
    const result = store.resetBinding(id)
    if (result && !result.ok && result.reason === 'conflict') {
      setNotice({
        id,
        kind: 'conflict',
        conflict: result.conflict,
        binding: result.binding,
        fromReset: true,
      })
    } else {
      setNotice(null)
    }
  }

  const resetGlobal = (id, { ignoreConflict = false } = {}) => {
    const rowId = `${GLOBAL_PREFIX}${id}`
    const def = GLOBAL_SHORTCUT_DEFS.find(d => d.id === id)
    setRecordingId(null)
    if (!ignoreConflict && def?.defaultBinding) {
      const inAppConflict = findConflict(null, def.defaultBinding, overridesRef.current, mac, 'desktop')
      if (inAppConflict) {
        setNotice({
          id: rowId,
          kind: 'conflict',
          conflict: inAppConflict,
          conflictIsGlobal: false,
          binding: def.defaultBinding,
          fromReset: true,
        })
        return
      }
    }
    setNotice(null)
    if (typeof globalShortcuts?.reset === 'function') {
      Promise.resolve(globalShortcuts.reset(id)).then((res) => {
        if (!res) return
        if (res.state) setGlobalState(res.state)
        if (!res.ok) {
          const shortcutText = formatBindingCaps(def?.defaultBinding, mac).map(displayCap).join(' + ')
          setNotice({
            id: rowId,
            kind: 'error',
            message: globalShortcutErrorMessage(res.reason, shortcutText),
          })
        }
      }).catch(() => {
        const shortcutText = formatBindingCaps(def?.defaultBinding, mac).map(displayCap).join(' + ')
        setNotice({
          id: rowId,
          kind: 'error',
          message: globalShortcutErrorMessage('unavailable', shortcutText),
        })
      })
    }
  }

  const resetAllShortcuts = () => {
    setRecordingId(null)
    setNotice(null)
    store.resetAll()
    if (typeof globalShortcuts?.reset === 'function') {
      for (const def of GLOBAL_SHORTCUT_DEFS) {
        const entry = globalState?.items?.[def.id]
        const binding = entry !== undefined ? entry.binding : def.defaultBinding
        if (!bindingsEqual(binding, def.defaultBinding, mac)) {
          resetGlobal(def.id, { ignoreConflict: true })
        }
      }
    }
  }

  const acceptConflict = () => {
    if (!notice || notice.kind !== 'conflict') return
    if (isGlobalRecordId(notice.id)) {
      const gid = stripGlobalPrefix(notice.id)
      const conflictId = notice.conflict?.id
      setRecordingId(null)
      setNotice(null)
      commitGlobalBinding(notice.id, gid, notice.binding, {
        onSuccess: () => {
          if (conflictId) store.setBinding(conflictId, null)
        },
      })
      return
    }
    if (notice.conflictIsGlobal && notice.conflict?.id && typeof globalShortcuts?.set === 'function') {
      const gid = notice.conflict.id
      Promise.resolve(globalShortcuts.set(gid, null)).then((res) => {
        if (res?.state) setGlobalState(res.state)
      }).catch(() => {})
    }
    if (notice.fromReset) store.resetBinding(notice.id, { replaceConflict: true })
    else store.setBinding(notice.id, notice.binding, { replaceConflict: true })
    setRecordingId(null)
    setNotice(null)
  }

  return h('div', { className: 'bt-sc-page' },
    h('div', { className: 'bt-sc-bar', 'data-tour': 'sc-search' },
      h('div', { className: 'bt-sc-search-wrap' },
        h('span', { className: 'bt-sc-search-ico', 'aria-hidden': true }, h(SearchIcon)),
        h('input', {
          type: 'text',
          className: 'bt-input bt-sc-search',
          value: query,
          placeholder: t('Filter shortcuts…'),
          'aria-label': t('Filter shortcuts…'),
          onChange: event => setQuery(event.target.value),
        }),
        query
          ? h('button', {
            type: 'button',
            className: 'bt-icon-btn bt-sc-clear',
            'aria-label': t('Clear search'),
            onClick: () => setQuery(''),
          }, h(CloseIcon))
          : null),
      hasCustom
        ? h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          onClick: resetAllShortcuts,
        }, t('Reset all'))
        : null),
    visibleGlobalDefs.length === 0 && grouped.length === 0 && fixedRows.length === 0
      ? h('div', { className: 'bt-empty' }, t('No matching shortcuts'))
      : null,
    visibleGlobalDefs.length > 0
      ? h(Section, { key: 'global', title: t('Global shortcuts') },
        globalState?.wayland
          ? h('div', { className: 'bt-sc-note', role: 'status' },
            t('Global shortcuts are restricted on Wayland. Use the system tray menu to open Quick Assistant.'))
          : null,
        visibleGlobalDefs.map((def) => {
          const rowId = `${GLOBAL_PREFIX}${def.id}`
          const entry = globalState?.items?.[def.id]
          const binding = entry !== undefined ? entry.binding : def.defaultBinding
          const caps = formatBindingCaps(binding, mac)
          const customized = !bindingsEqual(binding, def.defaultBinding, mac)
          const isRecording = recordingId === rowId
          const rowNotice = notice?.id === rowId ? notice : null
          const registrationError = !rowNotice && entry?.error && binding
            ? globalShortcutErrorMessage(entry.error, caps.map(displayCap).join(' + '))
            : null
          const label = labelForDef(def, classic)
          return h('div', { key: rowId, className: 'bt-sc-item', 'data-shortcut-row': rowId, 'data-setting': `shortcut:${rowId}` },
            h(Row, {
              label: h('span', { className: 'bt-sc-name' },
                label,
                customized ? h('span', { className: 'bt-sc-dot', 'aria-label': t('Customized') }) : null),
            },
            h('div', { className: 'bt-sc-controls' },
              customized
                ? h('button', {
                  type: 'button',
                  className: 'bt-mini bt-sc-reset',
                  onClick: () => resetGlobal(def.id),
                }, t('Reset'))
                : null,
              h('button', {
                type: 'button',
                className: 'bt-sc-keybtn',
                'data-recording': isRecording ? '' : undefined,
                'data-empty': !isRecording && caps.length === 0 ? '' : undefined,
                'aria-label': isRecording
                  ? t('Press keys for {name}', { name: label })
                  : `${label}: ${caps.length > 0 ? caps.map(displayCap).join(' ') : t('Not set')}`,
                onClick: () => startRecording(rowId),
              },
              isRecording
                ? h('span', { className: 'bt-sc-prompt' }, t('Press keys…'))
                : caps.length > 0
                  ? h(KeyCaps, { caps })
                  : h('span', { className: 'bt-sc-unset' }, t('Not set'))))),
            rowNotice?.kind === 'conflict'
              ? h('div', { className: 'bt-sc-alert', role: 'alert' },
                h('span', { className: 'bt-sc-alert-text' },
                  t('Already used by {name}', { name: labelForDef(rowNotice.conflict, classic) })),
                h('div', { className: 'bt-sc-alert-actions' },
                  h('button', { type: 'button', className: 'bt-mini', onClick: () => setNotice(null) }, t('Cancel')),
                  h('button', { type: 'button', className: 'bt-mini bt-sc-replace', onClick: acceptConflict }, t('Replace'))))
              : rowNotice?.kind === 'error'
                ? h('div', { className: 'bt-sc-alert', role: 'alert' },
                  h('span', { className: 'bt-sc-alert-text' }, rowNotice.message))
                : registrationError
                  ? h('div', { className: 'bt-sc-alert', role: 'alert' },
                    h('span', { className: 'bt-sc-alert-text' }, registrationError))
                  : null)
        }))
      : null,
    grouped.map((group, groupIndex) => h(Section, { key: group.id, title: t(group.label), tour: groupIndex === 0 ? 'sc-list' : undefined },
      group.items.map((def) => {
        const binding = effectiveBinding(def.id, overrides)
        const caps = formatBindingCaps(binding, mac)
        const customized = store.isCustomized(def.id)
        const suppressed = !customized && Object.hasOwn(overrides, def.id)
        const isRecording = recordingId === def.id
        const rowNotice = notice?.id === def.id ? notice : null
        const label = labelForDef(def, classic)
        return h('div', { key: def.id, className: 'bt-sc-item', 'data-shortcut-row': def.id, 'data-setting': `shortcut:${def.id}` },
          h(Row, {
            label: h('span', { className: 'bt-sc-name' },
              label,
              customized ? h('span', { className: 'bt-sc-dot', 'aria-label': t('Customized') }) : null),
          },
          h('div', { className: 'bt-sc-controls' },
            customized || suppressed
              ? h('button', {
                type: 'button',
                className: 'bt-mini bt-sc-reset',
                onClick: () => resetOne(def.id),
              }, t('Reset'))
              : null,
            h('button', {
              type: 'button',
              className: 'bt-sc-keybtn',
              'data-recording': isRecording ? '' : undefined,
              'data-empty': !isRecording && caps.length === 0 ? '' : undefined,
              'aria-label': isRecording
                ? t('Press keys for {name}', { name: label })
                : `${label}: ${caps.length > 0 ? caps.map(displayCap).join(' ') : t('Not set')}`,
              onClick: () => startRecording(def.id),
            },
            isRecording
              ? h('span', { className: 'bt-sc-prompt' }, t('Press keys…'))
              : caps.length > 0
                ? h(KeyCaps, { caps })
                : h('span', { className: 'bt-sc-unset' }, t('Not set'))))),
          rowNotice?.kind === 'conflict'
            ? h('div', { className: 'bt-sc-alert', role: 'alert' },
              h('span', { className: 'bt-sc-alert-text' },
                t('Already used by {name}', { name: labelForDef(rowNotice.conflict, classic) })),
              h('div', { className: 'bt-sc-alert-actions' },
                h('button', { type: 'button', className: 'bt-mini', onClick: () => setNotice(null) }, t('Cancel')),
                h('button', { type: 'button', className: 'bt-mini bt-sc-replace', onClick: acceptConflict }, t('Replace'))))
            : null,
          rowNotice?.kind === 'error'
            ? h('div', { className: 'bt-sc-alert', role: 'alert' },
              h('span', { className: 'bt-sc-alert-text' }, rowNotice.message))
            : null)
      }))),
    fixedRows.length > 0
      ? h(Section, { key: 'fixed', title: t('Fixed') },
        fixedRows.map(row => h(Row, { key: row.id, label: row.label },
          h(KeyCaps, { caps: row.caps }))))
      : null)
}

export const SHORTCUTS_PAGE_CSS = `
.bt-sc-page{display:flex;flex-direction:column;gap:20px}
.bt-sc-bar{display:flex;align-items:center;gap:8px}
.bt-sc-search-wrap{position:relative;flex:1 1 auto;display:flex;align-items:center}
.bt-sc-search-ico{position:absolute;left:10px;display:inline-flex;color:var(--bt-ink-3);pointer-events:none}
.bt-sc-search{width:100%;padding-left:32px;padding-right:32px}
.bt-sc-clear{position:absolute;right:4px}
.bt-sc-item{display:flex;flex-direction:column}
.bt-sc-page .bt-set-row{flex-direction:row;align-items:center;justify-content:space-between;min-height:44px;padding:10px 14px;gap:12px}
.bt-sc-page .bt-set-row>.bt-set-copy{width:auto;flex:1 1 auto;min-width:0}
.bt-sc-item>.bt-set-row{border-top:0}
.bt-sc-name{display:inline-flex;align-items:center;gap:6px}
.bt-sc-dot{width:6px;height:6px;border-radius:50%;corner-shape:round;background:var(--bt-accent);flex:none}
.bt-sc-controls{display:inline-flex;align-items:center;gap:8px;flex:none}
.bt-sc-reset{color:var(--bt-ink-2)}
.bt-sc-keybtn{display:inline-flex;align-items:center;justify-content:center;min-width:68px;min-height:28px;padding:4px 8px;border:1px solid var(--bt-line);border-radius:8px;background:var(--bt-card);color:var(--bt-ink);font:inherit;cursor:pointer;transition:background-color .12s ease,border-color .12s ease}
.bt-sc-keybtn:hover{background:var(--bt-hover);border-color:var(--bt-line-2)}
.bt-sc-keybtn:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-sc-keybtn[data-recording]{border-color:var(--bt-accent);background:color-mix(in srgb,var(--bt-accent) 10%,var(--bt-card))}
.bt-sc-keybtn[data-empty]{border-style:dashed}
.bt-sc-prompt{font-size:12px;line-height:16px;font-weight:500;color:var(--bt-accent);white-space:nowrap}
.bt-sc-unset{font-size:12px;line-height:16px;color:var(--bt-ink-3);white-space:nowrap}
.bt-sc-note{margin:10px 12px 2px;padding:8px 10px;border-radius:8px;background:color-mix(in srgb,var(--bt-accent) 8%,var(--bt-card));color:var(--bt-ink-2);font-size:12px;line-height:16px}
.bt-sc-alert{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:0 12px 10px;padding:6px 10px;border-radius:8px;background:color-mix(in srgb,var(--bt-danger) 10%,var(--bt-card));color:var(--bt-danger);font-size:12px;line-height:16px}
.bt-sc-alert-text{min-width:0}
.bt-sc-alert-actions{display:inline-flex;align-items:center;gap:6px;flex:none}
.bt-sc-replace{background:color-mix(in srgb,var(--bt-danger) 16%,var(--bt-card));color:var(--bt-danger);font-weight:600}
`
