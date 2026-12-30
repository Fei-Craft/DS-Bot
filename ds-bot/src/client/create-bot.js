import { createElement as h, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { BotMark } from './mark.js'
import { CharacterGrid } from './bot-settings.js'
import { AvatarLibraryPanel, avatarImage } from './avatar-library.js'
import { DEFAULT_SHAPES, DEFAULT_COLORS } from '../shared/characters.js'
import { ChevronLeftIcon, ChevronRightIcon, CloseIcon } from './icons.js'
import { useCloseLayer, useEscape } from './overlay-hooks.js'
import { Dialog } from './ui/dialog.js'
import { createPayload, freshBotName, startModel } from './bot-draft.js'
import { AgentPresetMenu, useAgentPresets } from './agent-preset-menu.js'
import { defaultPreset, presetState } from './agent-preset.js'
import { FolderMenu } from './folder-menu.js'
import { ModelMenu, manageModels, useAgentModels } from './model-menu.js'
import { CliList, ReadingModels, RunModeSwitch, useLocalAgents } from './agent-cards.js'
import { agentAvatar, isLocalRoute, modelsFor, routeOf } from '../shared/agent-routes.js'
import { hostText, t } from './i18n.js'
import { nameProblem } from '../shared/mentions.js'
import { WorkMode } from './work-mode.js'

const pick = list => list[Math.floor(Math.random() * list.length)]
const randomLook = (avoid = {}) => {
  const shapes = DEFAULT_SHAPES.filter(shape => shape !== avoid.shape)
  const colors = DEFAULT_COLORS.filter(color => color !== avoid.color)
  return { shape: pick(shapes), color: pick(colors) }
}
const findApiModel = (apiModels, ref) => (ref ? apiModels.find(item => item.ref === ref) : undefined)
const isValidApiSelection = (entry, pickedNeedsKey) => Boolean(entry && (entry.needsKey !== true || pickedNeedsKey))
const withoutWorkerModel = (value) => {
  const next = { ...value }
  delete next.workerModel
  return next
}

// The new-Bot form: look, identity, workspace, then engine and model. Nothing exists until Create.
// `inline` drops the pane's header for a form shown inside Settings.
export function CreateBot({ roster, actions, start, brief = '', onBack, canGoBack, onCreated, inline = false, modal = true, initialDraft = null, onDraftChange = null }) {
  const [look, setLook] = useState(() => initialDraft?.look ?? randomLook())
  const [image, setImage] = useState(() => initialDraft?.image ?? null)
  const [library, setLibrary] = useState(false)
  const [moreOpen, setMoreOpen] = useState(() => Boolean(initialDraft?.moreOpen))
  const moreId = useId()
  const [name, setName] = useState(() => initialDraft?.name ?? start?.name ?? '')
  const [mode, setMode] = useState(() => initialDraft?.mode ?? 'model')
  const defaultWorkMode = roster.prefs?.defaultWorkMode === 'router' ? 'router' : 'direct'
  const apiModels = modelsFor(roster.models)
  const draftWorkerModel = initialDraft?.routing?.workerModel
  const draftWorkerEntry = draftWorkerModel && !isLocalRoute(draftWorkerModel) ? findApiModel(apiModels, draftWorkerModel) : undefined
  const draftWorkerValid = !draftWorkerModel || isLocalRoute(draftWorkerModel) || isValidApiSelection(draftWorkerEntry, Boolean(initialDraft?.workerModelPickedNeedsKey))
  const [routing, setRouting] = useState(() => {
    const draftRouting = initialDraft?.routing
    if (!draftRouting) return {}
    return draftWorkerValid ? draftRouting : withoutWorkerModel(draftRouting)
  })
  const [workerModelPickedNeedsKey, setWorkerModelPickedNeedsKey] = useState(
    () => Boolean(draftWorkerValid && draftWorkerEntry?.needsKey === true && initialDraft?.workerModelPickedNeedsKey),
  )
  const workMode = routing.workMode ?? defaultWorkMode
  const defaultModel = startModel(roster)
  const draftModelEntry = findApiModel(apiModels, initialDraft?.model)
  const draftModelValid = isValidApiSelection(draftModelEntry, Boolean(initialDraft?.modelPickedNeedsKey))
  const [model, setModel] = useState(() => (draftModelValid ? initialDraft.model : defaultModel))
  const [modelPickedNeedsKey, setModelPickedNeedsKey] = useState(
    () => Boolean(draftModelValid && draftModelEntry?.needsKey === true && initialDraft?.modelPickedNeedsKey),
  )
  const [agentModel, setAgentModel] = useState(() => initialDraft?.agentModel ?? '')
  const [ownLook, setOwnLook] = useState(() => Boolean(initialDraft?.ownLook))
  const [effort, setEffort] = useState(() => (draftModelValid ? initialDraft?.effort : undefined))
  const [agentEffort, setAgentEffort] = useState(() => initialDraft?.agentEffort)
  const [pickedPreset, setPickedPreset] = useState(() => initialDraft?.pickedPreset)
  const { presets, dsBotDefault, error: presetError, refresh: refreshPresets } = useAgentPresets(actions)
  const pickedPresetState = typeof pickedPreset === 'string' && pickedPreset !== '' ? presetState(pickedPreset, presets, dsBotDefault) : null
  const invalidPickedPreset = Boolean(pickedPresetState && !pickedPresetState.pending && (pickedPresetState.missing || pickedPresetState.broken !== undefined))
  const validPickedPreset = invalidPickedPreset ? undefined : pickedPreset
  const inheritedPreset = presetState(roster.prefs?.defaultBotPreset, presets, dsBotDefault)
  const usableInheritedPreset = !inheritedPreset.pending && !inheritedPreset.missing && inheritedPreset.broken === undefined
  const agentPreset = validPickedPreset === undefined ? (usableInheritedPreset ? inheritedPreset.id : null) : validPickedPreset
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const fileRef = useRef(null)
  const dialogRef = useRef(null)
  const portalRef = inline ? undefined : dialogRef
  const [localRefreshEpoch, setLocalRefreshEpoch] = useState(0)
  const prevModalRef = useRef(modal)
  useEffect(() => {
    const wasModal = prevModalRef.current
    prevModalRef.current = modal
    if (!inline && !wasModal && modal) {
      setLocalRefreshEpoch(epoch => epoch + 1)
    }
  }, [inline, modal])
  const localAgentsBase = mode === 'local'
    ? 'local'
    : (workMode === 'router' && isLocalRoute(routing.workerModel) ? routeOf(routing.workerModel) : false)
  const localAgentsWanted = localAgentsBase ? `${localAgentsBase}:${localRefreshEpoch}` : false
  const localAgents = useLocalAgents(localAgentsWanted)
  const [reading, readModels] = useAgentModels(actions)
  const [role, setRole] = useState(() => initialDraft?.role ?? '')
  const [instructions, setInstructions] = useState(() => initialDraft?.instructions ?? '')
  const [workDir, setWorkDir] = useState(() => initialDraft?.workDir ?? '')
  const [extraDirs, setExtraDirs] = useState(() => initialDraft?.extraDirs ?? [])
  // Consume the stashed inline draft once on mount so later edits or leaving
  // bots/new without clicking Configure a model cannot revert to a stale snapshot.
  useEffect(() => {
    if (inline && initialDraft) onDraftChange?.(null)
  }, [])
  const local = mode === 'local'
  const selectedApiModel = findApiModel(apiModels, model)
  const invalidModel = Boolean(model) && !isValidApiSelection(selectedApiModel, modelPickedNeedsKey)
  const localAgentsVerified = localAgents.known && !localAgents.error && !localAgents.scanning
  const hasLocalRoute = (ref) => {
    const route = routeOf(ref)
    return localAgents.agents.some(agent => agent.route === route)
      || (roster.models ?? []).some(item => isLocalRoute(item?.ref) && routeOf(item.ref) === route)
  }
  const invalidAgentModel = agentModel !== '' && localAgentsVerified && !hasLocalRoute(agentModel)
  const validAgentModel = invalidAgentModel ? '' : agentModel
  const selectedWorkerApiModel = routing.workerModel && !isLocalRoute(routing.workerModel)
    ? findApiModel(apiModels, routing.workerModel)
    : undefined
  const invalidWorkerModel = Boolean(routing.workerModel) && (
    isLocalRoute(routing.workerModel)
      ? (localAgentsVerified && !hasLocalRoute(routing.workerModel))
      : !isValidApiSelection(selectedWorkerApiModel, workerModelPickedNeedsKey)
  )
  const activeRouting = invalidWorkerModel ? withoutWorkerModel(routing) : routing
  useEffect(() => {
    if (invalidModel) {
      setModel(defaultModel)
      setEffort(undefined)
      setModelPickedNeedsKey(false)
    } else if (modelPickedNeedsKey && selectedApiModel && selectedApiModel.needsKey !== true) {
      setModelPickedNeedsKey(false)
    }
  }, [invalidModel, defaultModel, modelPickedNeedsKey, selectedApiModel])
  useEffect(() => {
    if (invalidAgentModel) {
      setAgentModel('')
      setAgentEffort(undefined)
    }
  }, [invalidAgentModel])
  useEffect(() => {
    if (invalidPickedPreset) setPickedPreset(undefined)
  }, [invalidPickedPreset])
  useEffect(() => {
    if (invalidWorkerModel) {
      setRouting(prev => (prev.workerModel ? withoutWorkerModel(prev) : prev))
      setWorkerModelPickedNeedsKey(false)
    } else if (workerModelPickedNeedsKey && selectedWorkerApiModel && selectedWorkerApiModel.needsKey !== true) {
      setWorkerModelPickedNeedsKey(false)
    }
  }, [invalidWorkerModel, workerModelPickedNeedsKey, selectedWorkerApiModel])
  const activeModel = (invalidModel ? '' : model) || defaultModel
  const activeEffort = invalidModel ? undefined : effort
  const chosen = local ? validAgentModel : activeModel
  const chosenEffort = local ? (validAgentModel ? agentEffort : undefined) : activeEffort
  const cancel = () => {
    onDraftChange?.(null)
    onBack?.()
  }
  const closeSheet = () => {
    onDraftChange?.(null)
    actions.closeOverlay()
  }
  useEscape(cancel, modal)
  useCloseLayer(cancel, modal)
  const fallbackName = freshBotName(roster, t('New Bot'))
  const finalName = name.trim() || fallbackName
  const clash = roster.bots.some(bot => bot.name.toLowerCase() === finalName.toLowerCase())
  const problem = nameProblem(finalName)
  const blocked = busy || clash || Boolean(problem) || (local && chosen === '')
  const runFolder = task => Promise.resolve(task).catch((failure) => {
    setError(failure?.message ?? String(failure))
    return false
  })
  const create = async () => {
    if (blocked) return
    setError('')
    setBusy(true)
    try {
      const payload = createPayload({ name: finalName, look, image, model: chosen, effort: chosenEffort, brief, role, instructions, workDir, extraDirs, agentPreset: local ? undefined : validPickedPreset, ownLook, sectionId: start?.sectionId })
      // Omit workMode when untouched (and no custom workerModel) so the host resolves
      // prefs.defaultWorkMode against the final model; send explicit overrides as chosen.
      const workPatch = local ? null
        : activeRouting.workMode !== undefined
          ? (activeRouting.workMode === 'router'
            ? { workMode: 'router', ...(activeRouting.workerModel ? { workerModel: activeRouting.workerModel } : {}) }
            : { workMode: 'direct' })
          : (workMode === 'router' && activeRouting.workerModel ? { workMode: 'router', workerModel: activeRouting.workerModel } : null)
      const bot = await actions.createBot(workPatch ? { ...payload, ...workPatch } : payload)
      onDraftChange?.(null)
      onCreated(bot)
    } catch (failure) {
      setError(failure?.message ?? String(failure))
      setBusy(false)
    }
  }
  const createOnEnter = (event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); void create() } }
  const upload = (file) => {
    if (!file) return
    setError('')
    avatarImage(file).then(setImage, failure => setError(failure?.message ?? String(failure)))
  }
  const pickAgent = (agent) => {
    const next = `${agent.route}/default`
    if (next !== agentModel) {
      setAgentModel(next)
      setAgentEffort(undefined)
    }
    readModels(agent.route)
  }
  const defaultInfo = defaultPreset(presets, dsBotDefault)
  const createPresetError = Boolean(presetError) || (agentPreset === null && defaultInfo.error)
  const createPresetNote = presetError
    ? t('The preset list could not be loaded.')
    : validPickedPreset === undefined && inheritedPreset.pending
      ? t('Loading…')
      : !agentPreset && (defaultInfo.fallback || defaultInfo.error)
        ? defaultInfo.description
        : null
  const worn = local && chosen !== '' && !ownLook ? agentAvatar(routeOf(chosen))?.image : undefined
  const previewLook = image ? { ...look, image } : worn ? { ...look, image: worn } : look
  const hasApiModels = apiModels.some(item => item.needsKey !== true)
  const openModels = manageModels(actions)
  const showConfigureModel = !local && !chosen && !hasApiModels && Boolean(openModels)
  const snapshotDraft = () => ({
    look, image, moreOpen, name, mode, routing: activeRouting, model: activeModel,
    modelPickedNeedsKey: !invalidModel && modelPickedNeedsKey,
    workerModelPickedNeedsKey: !invalidWorkerModel && workerModelPickedNeedsKey,
    agentModel: validAgentModel, ownLook,
    effort: activeEffort, agentEffort: validAgentModel ? agentEffort : undefined, pickedPreset: validPickedPreset, role, instructions, workDir, extraDirs,
  })
  const openSettingsForModel = (page = 'models', id = null) => {
    if (inline) {
      onDraftChange?.(snapshotDraft())
      if (page === 'models' && id == null && actions.openModels) {
        actions.openModels()
        return
      }
      actions.openSettings?.(page, id)
      return
    }
    if (page === 'models' && id == null && actions.openModels) {
      actions.openModels({ keepNewChat: true })
      return
    }
    actions.openSettings?.(page, id, { keepNewChat: true })
  }
  const configureModel = () => {
    if (!openModels) return
    openSettingsForModel('models')
  }
  const openSettingsForModelRef = useRef(openSettingsForModel)
  useLayoutEffect(() => {
    openSettingsForModelRef.current = openSettingsForModel
  })
  const hasOpenModels = Boolean(openModels)
  const modelMenuActions = useMemo(() => (
    hasOpenModels || actions.openSettings
      ? new Proxy(actions, {
          get: (target, key) => {
            if (key === 'openModels' && hasOpenModels) return () => openSettingsForModelRef.current('models')
            if (key === 'openSettings' && target.openSettings) {
              return (page, id = null, options = null) => (
                (page === 'models' || page === 'local-agents') && options == null
                  ? openSettingsForModelRef.current(page, id)
                  : target.openSettings(page, id, options)
              )
            }
            return target[key]
          },
        })
      : actions
  ), [actions, hasOpenModels])
  const collapsedLocalScanning = !moreOpen && local && chosen === '' && (!localAgents.known || localAgents.scanning)
  const collapsedLocalNote = !moreOpen && local && chosen === ''
    ? (collapsedLocalScanning
        ? t('Looking for agent CLIs…')
        : localAgents.error
          ? t('Could not load local agents.')
          : localAgents.agents.length === 0
            ? t('No agent CLIs found')
            : t('Select a local agent in More options.'))
    : null
  const presetSummary = validPickedPreset === undefined && inheritedPreset.pending
    ? t('Loading…')
    : presetState(agentPreset, presets, dsBotDefault).name
  const selectedAgent = local && chosen !== ''
    ? (localAgents.agents.find(agent => agent.route === routeOf(chosen))?.name
      ?? (roster.models ?? []).find(item => routeOf(item.ref) === routeOf(chosen))?.providerName)
    : undefined
  const moreSummary = local
    ? (selectedAgent ? `${t('Local agent')} · ${selectedAgent}` : t('Local agent'))
    : `${t('Model API')} · ${presetSummary}`
  const modelMenu = h(ModelMenu, {
    bot: { id: 'new-bot', name: finalName, model: chosen || undefined, effort: chosenEffort },
    roster,
    actions: modelMenuActions,
    wide: true,
    portalRef,
    onPick: (ref) => {
      if (local) {
        if (ref !== agentModel) { setAgentModel(ref); setAgentEffort(undefined) }
        return
      }
      if (ref !== activeModel) {
        setModel(ref)
        setEffort(undefined)
        setModelPickedNeedsKey(apiModels.find(item => item.ref === ref)?.needsKey === true)
      }
    },
    onPickEffort: (picked) => {
      if (local) { setAgentEffort(picked ?? null); return }
      if (model === '' && activeModel !== '') setModel(activeModel)
      setEffort(picked ?? null)
    },
  })
  const card = h('div', { className: 'bt-create-card' },
    h('div', { className: 'bt-create-preview' },
      // The key remounts the mark, so every new pick plays the pop.
      h('span', { key: `${look.shape}:${look.color}:${previewLook.image ? 'photo' : ''}`, className: 'bt-create-pop' },
        h(BotMark, { look: previewLook, bot: { id: 'new-bot' }, size: 88, live: true, gaze: true, pokeable: true })),
      h('div', { className: 'bt-create-preview-row' },
        h('span', { className: 'bt-create-name' }, finalName),
        !image ? h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm bt-create-shuffle',
          onClick: () => { setImage(null); setOwnLook(true); setLook(current => randomLook(current)) },
        }, t('Shuffle')) : null)),
    h('div', { className: 'bt-create-section' },
      h('label', { className: 'bt-field' },
        h('span', { className: 'bt-field-label' }, t('Name')),
        h('input', {
          className: 'bt-input', autoFocus: !inline, value: name, placeholder: fallbackName, maxLength: 40, 'aria-label': t('Name'),
          onChange: event => setName(event.target.value),
          onKeyDown: createOnEnter,
        }),
        problem ? h('span', { className: 'bt-note bt-danger' }, hostText(problem))
          : clash ? h('span', { className: 'bt-note bt-danger' }, t('A Bot named {name} already exists', { name: finalName })) : null),
      h('label', { className: 'bt-field' },
        h('span', { className: 'bt-field-label' }, t('Instructions')),
        h('textarea', { className: 'bt-input bt-input-area bt-create-instructions', value: instructions, placeholder: t('What this Bot is for…'), 'aria-label': t('Instructions'), onChange: event => setInstructions(event.target.value) })),
      !local || chosen !== '' ? h('div', { className: 'bt-field' },
        h('span', { className: 'bt-field-label' }, t('Model'), local && reading ? h(ReadingModels) : null),
        showConfigureModel
          ? h('div', { className: 'bt-create-model-row' },
              modelMenu,
              h('button', { type: 'button', className: 'bt-soft bt-create-model-configure', onClick: configureModel }, t('Configure a model')))
          : modelMenu,
        !chosen ? h('span', { className: 'bt-note' }, hasApiModels
          ? t('Pick a model here, or the Bot asks for one in its chat.')
          : openModels
            ? t('Or pick a model in chat later.')
            : t('Add a provider and a model in DeepSeek Harness first, or pick one in the Bot\'s chat later.')) : null) : null),
    h('div', { className: 'bt-create-more' },
      h('button', {
        type: 'button',
        className: 'bt-create-more-toggle',
        'aria-expanded': moreOpen,
        'aria-controls': moreOpen ? moreId : undefined,
        onClick: () => setMoreOpen(open => !open),
      },
      h('span', { className: 'bt-create-more-lead' },
        h('span', { className: 'bt-create-more-chevron', 'data-open': moreOpen || undefined, 'aria-hidden': true }, h(ChevronRightIcon)),
        h('span', { className: 'bt-create-more-title' }, t('More options'))),
      !moreOpen ? h('span', { className: 'bt-create-more-summary' }, moreSummary) : null),
      moreOpen ? h('div', { id: moreId, className: 'bt-create-more-body' },
        h('div', { className: 'bt-create-looks' },
          h(CharacterGrid, {
            look, hasPhoto: Boolean(image),
            onShape: (shape) => { setImage(null); setOwnLook(true); setLook(current => ({ ...current, shape })) },
            onColor: (color) => { setImage(null); setOwnLook(true); setLook(current => ({ ...current, color })) },
          }),
          h('div', { className: 'bt-actions bt-create-lookbar' },
            h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => fileRef.current?.click() }, image ? t('Replace photo') : t('Upload photo')),
            h('button', { type: 'button', className: 'bt-soft bt-soft-sm', 'aria-expanded': library, onClick: () => setLibrary(value => !value) }, t('Library')),
            image ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setImage(null) }, t('Remove photo')) : null,
            h('input', { ref: fileRef, type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', hidden: true, onChange: (event) => { const file = event.target.files?.[0]; event.target.value = ''; upload(file) } }))),
        // The library is a block of its own under the look, not a part of the button row.
        library ? h(AvatarLibraryPanel, { actions, onPick: entry => { setImage(entry.image); setLibrary(false) } }) : null,
        h('label', { className: 'bt-field' },
          h('span', { className: 'bt-field-label' }, t('Label')),
          h('input', { className: 'bt-input', value: role, placeholder: t('Research, admin…'), maxLength: 24, 'aria-label': t('Label'), onChange: event => setRole(event.target.value), onKeyDown: createOnEnter })),
        h('div', { className: 'bt-field' },
          h('span', { className: 'bt-field-label' }, t('Working folder')),
          h(FolderMenu, {
            value: workDir || undefined,
            extraDirs,
            multiple: true,
            wide: true,
            portalRef,
            actions,
            run: runFolder,
            onCommit: ({ workDir: nextDir = '', extraDirs: nextExtras = [] }) => { setWorkDir(nextDir); setExtraDirs(nextExtras) },
          })),
        h(RunModeSwitch, { mode, setMode }),
        local ? h('div', { className: 'bt-field' },
          h('span', { className: 'bt-field-label' }, t('Local agent')),
          h(CliList, { ...localAgents, selected: routeOf(chosen), onPick: pickAgent, actions: modelMenuActions })) : null,
        !local ? h(WorkMode, {
          mode: workMode, model: activeRouting.workerModel, actions: modelMenuActions, roster, portalRef, disabled: busy,
          change: (patch) => {
            if ('workerModel' in patch) {
              const nextWorker = patch.workerModel
              setWorkerModelPickedNeedsKey(
                Boolean(nextWorker) && !isLocalRoute(nextWorker) && findApiModel(apiModels, nextWorker)?.needsKey === true,
              )
            }
            setRouting(prev => ({ ...prev, ...patch }))
          },
        }) : null,
        !local ? h('div', { className: 'bt-field' },
          h('span', { className: 'bt-field-label' }, t('Agent preset')),
          h(AgentPresetMenu, { value: agentPreset, presets, dsBotDefault, error: presetError, onPick: setPickedPreset, onRefresh: refreshPresets, allowReselect: true, wide: true, portalRef }),
          createPresetNote ? h('span', { className: createPresetError ? 'bt-note bt-danger' : 'bt-note', role: createPresetError ? 'alert' : undefined }, createPresetNote) : null) : null) : null),
    !moreOpen && !local && createPresetError && createPresetNote
      ? h('span', { className: 'bt-note bt-danger', role: 'alert' }, createPresetNote)
      : null,
    collapsedLocalNote
      ? h('span', { className: collapsedLocalScanning ? 'bt-note' : 'bt-note bt-danger', role: collapsedLocalScanning ? 'status' : 'alert' }, collapsedLocalNote)
      : null,
    error ? h('div', { className: 'bt-error', role: 'alert', style: { padding: 0 } }, error) : null,
    h('div', { className: 'bt-create-foot' },
      h('button', { type: 'button', className: 'bt-soft', onClick: cancel }, canGoBack ? t('Back') : t('Cancel')),
      h('button', { type: 'button', className: 'bt-send bt-create-go', disabled: blocked, onClick: () => void create() }, busy ? t('Creating…') : t('Create'))))
  if (inline) return h('div', { className: 'bt-create-inline', role: 'group', 'aria-label': t('Create Bot') }, card)
  return h(Dialog, { variant: 'sheet', ariaModal: modal, dismiss: 'none', dialogRef, label: t('Create Bot'), className: 'bt-create' },
    h('div', { className: 'bt-create-head' },
      canGoBack ? h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Back to new chat'), onClick: cancel }, h(ChevronLeftIcon)) : h('span', { className: 'bt-create-gap' }),
      h('span', { className: 'bt-create-title' }, t('Create Bot')),
      h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Close'), onClick: closeSheet }, h(CloseIcon))),
    h('div', { className: 'bt-create-body' }, card))
}
