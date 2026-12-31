// What the settings pages show, page by page, apart from the window around it. The rail's
// pages (settings.js) and the input's own rows (settings-live.js) draw from here, so a
// setting is the same control with the same save wherever it is met.
import { Component, createElement as h, useEffect, useMemo, useRef, useState } from 'react'
import { isMainOf } from './sources.js'
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, PlusIcon } from './icons.js'
import { AdminStar, BotAvatar, RoomAvatar } from './mark.js'
import { AgentBadge } from './agent-badge.js'
import { modelLine } from './bot-models-page.js'
import { Collapse } from './ui/collapse.js'
import { Choice, Segmented, SelectMenu, SettingRow as SetRow, SettingSection as SetSection, Switch } from './ui/controls.js'
import { Dialog } from './ui/dialog.js'
import { FolderMenu } from './folder-menu.js'
import { ModelMenu } from './model-menu.js'
import { WorkerRoutingSection } from './worker-settings.js'
import { AgentPresetMenu, useAgentPresets } from './agent-preset-menu.js'
import { isLocalRoute } from '../shared/agent-routes.js'
import { restHourChoices, restHoursOf } from '../shared/rest-hours.js'
import { noteClientError } from './diagnostics.js'
import { formatRestoredBotToast } from './team-core/bot-recycle-bin-actions.js'
import { t } from './i18n.js'
import { runningEnterMode } from './enter-key.js'
import { PREFERENCE_ITEMS, SettingsPreferences } from './settings-preferences.js'
import {
  AboutPage, ApiPage, AppearancePage, BotModelsPage, BotSettingsForm, BrowserPage, CapabilitiesPage, CloudAccountPage, ComputerPage, ConnectorsPage,
  CreateBot, DeepSeekServicesPage, FeedbackPage, GroupSettingsForm, ImPage, KeptPrivateSection, LocalAgentsPage, NewGroupForm, PhonePage, PluginsPage,
  PrivacyPage, ProviderPage, ProvidersPage, SchedulesPage, SecretsPage, ShortcutsPage, UsagePage, VoiceSettingsPage,
} from './settings-pages.js'

// Every page with a place of its own, beside the engine's sections (`dsh`).
const PAGES = new Set(['overview', 'account', 'general', 'voice', 'shortcuts', 'appearance', 'models', 'local-agents', 'bot-models', 'deepseek-services', 'bots', 'groups', 'schedules', 'connectors', 'plugins', 'im', 'phone', 'api', 'computer', 'browser', 'web-search', 'capabilities', 'secrets', 'usage', 'about', 'privacy', 'feedback'])
// A domain's name opens its first page. `guide` was the landing page before Overview.
const ALIASES = { team: 'bots', extensions: 'plugins', connect: 'im', tools: 'computer', guide: 'overview' }
// DSH sections DS Bot's own pages already hold.
const MERGED_SECTIONS = new Set(['general', 'models', 'plugins', 'web-search', 'engine-diagnostics', 'account'])
const DIAGNOSTIC_TARGETS = new Set(['shell', 'agent-loop', 'subagent', 'inventory'])
// DSH General rows placed in Appearance, New Bots, Basics, or Privacy; the rest go under Advanced.
const LOOK_ITEMS = ['appearance', 'font-size']
const NEW_BOT_ITEMS = ['permission']
const BASIC_ITEMS = ['language', 'composer-enter']
const PRIVACY_ITEMS = ['session-log-deepseek']
const lookRows = dsh => LOOK_ITEMS.filter(id => (dsh?.items ?? []).some(row => row.id === id)).map(id => dshItem(dsh, id))
export const hasSection = (dsh, id) => (dsh?.sections ?? []).some(row => row.id === id)
const dshItem = (dsh, id) => h('div', { key: id, className: 'bt-dsh-item', 'data-item': id },
  dsh.preferences && PREFERENCE_ITEMS.has(id) ? h(SettingsPreferences, { id, preferences: dsh.preferences }) : dsh.renderSlot(dsh.items?.find(row => row.id === id)?.slot ?? 'settings.general.item', { SelectMenu }, { only: id }))

// Which pages this window can show: some need a host service, an account or the app's own window.
export function settingsPageAvailable({ actions, dsh }) {
  const ownWindow = dsh?.ownWindow ?? (dsh === undefined)
  return key => (key !== 'models' || actions.providers !== undefined)
    && (key !== 'deepseek-services' || actions.deepseekServices !== undefined)
    && (key !== 'voice' || actions.voiceStatus !== undefined)
    && (key !== 'account' || hasSection(dsh, 'account') || typeof actions.cloudAuthStatus === 'function')
    && (key !== 'web-search' || hasSection(dsh, 'web-search'))
    && (key !== 'shortcuts' || ownWindow)
}
export const dshPages = dsh => (dsh?.sections ?? []).filter(row => row.id !== '' && !MERGED_SECTIONS.has(row.id))

// What each MEMORY.md holds by default, in characters of entry text.
const MEMORY_SIZES = [
  { scope: 'group', label: 'Group memory size', size: 12_000 },
  { scope: 'bot', label: 'Bot memory size', size: 8_000 },
  { scope: 'team', label: 'Team memory size', size: 4_000 },
]
function MemorySize({ label, value, save, disabled = false }) {
  const [text, setText] = useState(String(value))
  useEffect(() => setText(String(value)), [value])
  const commit = () => {
    if (disabled) return
    const number = Number(text)
    if (Number.isInteger(number) && number >= 1_000 && number <= 200_000 && number !== value) save(number)
    else setText(String(value))
  }
  return h('input', { className: 'bt-input bt-set-number', type: 'number', min: 1_000, max: 200_000, step: 1_000, disabled, 'aria-label': label, value: text, onChange: event => setText(event.target.value), onBlur: commit, onKeyDown: event => { if (event.key === 'Enter') event.target.blur() } })
}

// Seconds a Bot's own chat waits for a command before it goes on in the background
// (host default 5; the host checks the range again).
const BACKGROUND_AFTER_SEC = 5
function SecondsField({ label, value, save, disabled = false }) {
  const [text, setText] = useState(String(value))
  useEffect(() => setText(String(value)), [value])
  const commit = () => {
    if (disabled) return
    const number = Number(text)
    if (text.trim() !== '' && Number.isInteger(number) && number >= 0 && number <= 600 && number !== value) save(number)
    else setText(String(value))
  }
  return h('input', { className: 'bt-input bt-set-number', type: 'number', min: 0, max: 600, step: 1, disabled, 'aria-label': label, value: text, onChange: event => setText(event.target.value), onBlur: commit, onKeyDown: event => { if (event.key === 'Enter') event.target.blur() } })
}

export function GeneralPage({ roster, actions, run, dsh, openAdvanced = 0, deviceSaves = 0 }) {
  const items = (dsh?.items ?? []).map(row => row.id).filter(id => id !== '')
  const newBotDsh = NEW_BOT_ITEMS.filter(id => items.includes(id))
  const basicDsh = BASIC_ITEMS.filter(id => items.includes(id))
  const more = items.filter(id => !LOOK_ITEMS.includes(id) && !NEW_BOT_ITEMS.includes(id) && !BASIC_ITEMS.includes(id) && !PRIVACY_ITEMS.includes(id))
  const prefs = roster.prefs ?? {}
  const readOnly = Boolean(roster?.readOnly)
  const inAgentMode = Boolean(actions.setSurface && actions.surfaceMode?.() === 'agent')
  const { presets, dsBotDefault, error: presetError, refresh: refreshPresets } = useAgentPresets(actions)
  const [advancedOpen, setAdvancedOpen] = useState(() => Boolean(openAdvanced))
  useEffect(() => { if (openAdvanced) setAdvancedOpen(true) }, [openAdvanced])
  return [
    // In Agent mode, keep the way back to Bot mode visible at the top.
    inAgentMode ? h(SetSection, { key: 'mode', settingId: 'surface-mode' },
      h(SetRow, { label: t('Bot mode') }, h('button', { type: 'button', className: 'bt-send bt-soft-sm', onClick: () => actions.setSurface('bot') }, t('Switch')))) : null,
    h(SetSection, { key: 'new-bots', title: t('New Bots') },
      h(SetRow, { label: t('Default model'), className: 'bt-set-model', tour: 'default-model', settingId: 'default-model' },
        h(ModelMenu, {
          bot: { id: 'new-bots', name: t('New Bots'), model: isLocalRoute(prefs.defaultBotModel) ? undefined : prefs.defaultBotModel },
          roster, actions, run, wide: true, withEfforts: false, disabled: readOnly,
          fallbackModel: roster.defaultModel,
          onPick: ref => run(actions.setPrefs({ defaultBotModel: ref })),
        }),
        prefs.defaultBotModel ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly, onClick: () => run(actions.setPrefs({ defaultBotModel: null })) }, t('Reset')) : null),
      h(SetRow, { label: t('Agent preset'), className: 'bt-set-model', settingId: 'default-agent-preset' },
        h(AgentPresetMenu, {
          value: prefs.defaultBotPreset, presets, dsBotDefault, error: presetError,
          onRefresh: refreshPresets, onPick: defaultBotPreset => run(actions.setPrefs({ defaultBotPreset })),
          wide: true, disabled: readOnly,
        }),
        prefs.defaultBotPreset ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly, onClick: () => run(actions.setPrefs({ defaultBotPreset: null })) }, t('Reset')) : null),
      ...newBotDsh.map(id => dshItem(dsh, id))),
    h(WorkerRoutingSection, { key: 'worker-routing', roster, actions, run, readOnly }),
    h(SetSection, { key: 'basics', tour: 'general-basics' },
      basicDsh.includes('language') ? dshItem(dsh, 'language') : null,
      h(SetRow, { label: t('Enter sends message'), settingId: 'enter-send' },
        h(Switch, { label: t('Enter sends message'), on: prefs.enterToSend !== false, disabled: readOnly, onChange: enterToSend => run(actions.setPrefs({ enterToSend })) })),
      !basicDsh.includes('composer-enter')
        ? h(SetRow, { label: t('Enter while running'), settingId: 'enter-while-running' },
          h(Choice, {
            label: t('Enter while running'),
            value: runningEnterMode(prefs),
            options: [['queue', 'Queue'], ['steer', 'Steer']],
            disabled: readOnly,
            pick: runningEnter => run(actions.setPrefs({ runningEnter })),
          }))
        : dshItem(dsh, 'composer-enter'),
      h(SetRow, { label: t('Always open full settings'), settingId: 'settings-expanded' },
        h(Switch, { label: t('Always open full settings'), on: prefs.settingsExpanded !== false, disabled: readOnly, onChange: settingsExpanded => run(actions.setPrefs({ settingsExpanded })) }))),
    h(SetSection, { key: 'approvals' },
      h(SetRow, { label: t('Approval model'), className: 'bt-set-model', settingId: 'approval-model' },
        h(ModelMenu, {
          bot: { id: 'approval-model', name: t('Approval model'), model: prefs.approvalModel || prefs.defaultBotModel || roster.defaultModel },
          roster: { ...roster, models: (roster.models ?? []).filter(model => !isLocalRoute(model.ref)) }, actions, run, wide: true, withEfforts: false, disabled: readOnly,
          onPick: ref => run(actions.setPrefs({ approvalModel: ref })),
        }),
        prefs.approvalModel ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly, onClick: () => run(actions.setPrefs({ approvalModel: null })) }, t('Follow team default')) : null)),
    h(LocationsSection, { key: 'places', actions, run, readOnly }),
    h(NetworkSection, { key: `network:${deviceSaves}` }),
    actions.setSurface && !inAgentMode ? h(SetSection, { key: 'classic-mode', settingId: 'surface-mode' },
      h(SetRow, { label: t('Classic Agent mode') },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => actions.setSurface('agent') }, t('Switch')))) : null,
    h(SetSection, { key: 'more', className: 'bt-dsh-items', tour: 'advanced' },
      h('button', {
        type: 'button',
        className: 'bt-set-row bt-set-collapse',
        'aria-expanded': advancedOpen,
        onClick: () => setAdvancedOpen(open => !open),
      },
      h('span', { className: 'bt-set-copy' },
        h('span', { className: 'bt-set-collapse-title' }, t('Advanced'))),
      h('span', { className: 'bt-chevron bt-collapse-chevron', 'data-open': advancedOpen || undefined }, h(ChevronDownIcon))),
      h(Collapse, { open: advancedOpen }, advancedOpen ? [
        h(SetRow, { key: 'recall', label: t('Bring up related memory'), settingId: 'memory-recall' },
          h(Switch, { label: t('Bring up related memory'), on: prefs.memoryAutoRecall !== false, disabled: readOnly, onChange: memoryAutoRecall => run(actions.setPrefs({ memoryAutoRecall })) })),
        roster.memoryReviewAvailable === true ? h(SetRow, { key: 'memory-review', label: t('Automatic memory review'), settingId: 'memory-review' },
          h(Switch, { label: t('Automatic memory review'), on: roster.memoryReview === true, disabled: readOnly, onChange: memoryReview => run(actions.setPrefs({ memoryReview })) })) : null,
        roster.memoryReviewAvailable === true ? h(SetRow, {
          key: 'memory-review-model', label: t('Automatic memory review model'), className: 'bt-set-model', settingId: 'memory-review-model',
          hint: t('Automatic memory review sends conversation excerpts and relevant saved memory entries to the selected model provider.'),
        },
        h(ModelMenu, {
          bot: { id: 'memory-review-model', name: t('Automatic memory review model'), model: prefs.memoryReviewModel },
          roster: { models: (roster.models ?? []).filter(model => !isLocalRoute(model.ref)) },
          actions, run, wide: true, withEfforts: false, disabled: readOnly,
          unsetLabel: t('Use Bot model'),
          onPick: ref => run(actions.setPrefs({ memoryReviewModel: ref })),
        })) : null,
        h(SetRow, {
          key: 'auxiliary-model', label: t('Auxiliary tasks model'), className: 'bt-set-model', settingId: 'auxiliary-model',
        },
        h(ModelMenu, {
          bot: { id: 'auxiliary-model', name: t('Auxiliary tasks model'), model: prefs.auxiliaryModel },
          roster: { models: (roster.models ?? []).filter(model => !isLocalRoute(model.ref)) },
          actions, run, wide: true, withEfforts: false, disabled: readOnly,
          unsetLabel: t('Use Bot model'),
          onPick: ref => run(actions.setPrefs({ auxiliaryModel: ref })),
        })),
        roster.learningAvailable === true ? h(SetRow, { key: 'learning', label: t('Automatic skill & AGENTS.md suggestions'), settingId: 'learning' },
          h(Switch, { label: t('Automatic skill & AGENTS.md suggestions'), on: roster.learningEnabled === true, disabled: readOnly, onChange: learning => run(actions.setPrefs({ learning })) })) : null,
        ...MEMORY_SIZES.map(({ scope, label, size }) => h(SetRow, { key: scope, label: t(label), settingId: `memory-limit-${scope}` },
          h(MemorySize, { label: t(label), value: prefs.memoryLimits?.[scope] ?? size, disabled: readOnly, save: value => run(actions.setPrefs({ memoryLimits: { [scope]: value } })) }))),
        h(SetRow, { key: 'rest', label: t('New part after a break (hours)'), settingId: 'rest-hours' },
          h(Choice, { label: t('New part after a break (hours)'), value: restHoursOf(prefs), options: restHourChoices(restHoursOf(prefs)).map(hours => [hours, hours === 0 ? t('Off') : String(hours)]), translate: false, disabled: readOnly, pick: restHours => run(actions.setPrefs({ restHours })) })),
        h(SetRow, { key: 'bg', label: t('Background commands after (seconds)'), settingId: 'background-after' },
          h(SecondsField, { label: t('Background commands after (seconds)'), value: prefs.backgroundAfterSec ?? BACKGROUND_AFTER_SEC, disabled: readOnly, save: backgroundAfterSec => run(actions.setPrefs({ backgroundAfterSec })) })),
        ...more.map(id => dshItem(dsh, id)),
      ] : null)),
  ]
}

// The desktop app's preload hands its window `dsBotApp` so data can be moved; in browser
// or standalone DSH sessions, `folders` still reports the live data path as read-only.
function LocationsSection({ actions, run, readOnly = false }) {
  const app = globalThis.dsBotApp
  const [team, setTeam] = useState(null)
  const [data, setData] = useState(null)
  // One change at a time: the data move checks the new folder against the team workspace, and
  // a later team workspace must not finish before an earlier one.
  const [moving, setMoving] = useState(false)
  const busy = useRef(false)
  useEffect(() => {
    void Promise.resolve(actions.folders()).then((info) => {
      setTeam(info?.team ?? null)
      if (app === undefined && info?.data) setData({ path: info.data, fixed: true })
    }).catch(() => {})
    if (app !== undefined) void Promise.resolve(app.dataLocation()).then(setData).catch(() => {})
  }, [])
  const pickTeam = (path) => {
    if (busy.current || readOnly) return undefined
    busy.current = true
    setMoving(true)
    return run(Promise.resolve(actions.setTeamWorkspace(path)).then((answer) => {
      setTeam(answer.team)
      app?.teamWorkspaceChanged(answer.team)
    }).finally(() => {
      busy.current = false
      setMoving(false)
    }))
  }
  return h(SetSection, { className: 'bt-set-places', tour: 'locations', settingId: 'locations' },
    h(SetRow, { label: t('Team workspace'), settingId: 'team-workspace' },
      team === null ? null : h(FolderMenu, { value: team, team: true, actions, run, onPick: pickTeam, disabled: moving || readOnly })),
    data === null ? null : h(SetRow, { label: t('Data location'), hint: data.path, settingId: 'data-location' },
      data.fixed ? null : h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: moving || readOnly, onClick: () => { if (!busy.current && !readOnly) void run(app.moveData(team ?? undefined)) } }, t('Change…'))))
}

const PROXY_OPTIONS = [
  ['system', 'System'],
  ['custom', 'Custom'],
  ['direct', 'No proxy'],
]

function NetworkSection() {
  const proxyApi = globalThis.dsBotApp?.proxy
  const [saved, setSaved] = useState(null)
  const [mode, setMode] = useState('system')
  const [url, setUrl] = useState('')
  const [bypass, setBypass] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const urlInputRef = useRef(null)
  const epochRef = useRef(0)

  useEffect(() => {
    if (!proxyApi) return
    let active = true
    void Promise.resolve(proxyApi.get()).then((info) => {
      if (!active || epochRef.current !== 0 || !info || typeof info !== 'object') return
      const next = {
        mode: info.mode === 'custom' || info.mode === 'direct' ? info.mode : 'system',
        url: typeof info.url === 'string' ? info.url : '',
        bypass: typeof info.bypass === 'string' ? info.bypass : '',
      }
      setSaved(next)
      setMode(next.mode)
      setUrl(next.url)
      setBypass(next.bypass)
    }).catch(() => {})
    return () => { active = false }
  }, [proxyApi])

  if (!proxyApi) return null

  const apply = (next) => {
    const seq = ++epochRef.current
    setBusy(true)
    setError('')
    void Promise.resolve(proxyApi.set(next)).then((result) => {
      if (seq !== epochRef.current) return
      const clean = {
        mode: result?.mode === 'custom' || result?.mode === 'direct' ? result.mode : 'system',
        url: typeof result?.url === 'string' ? result.url : next.url,
        bypass: typeof result?.bypass === 'string' ? result.bypass : next.bypass,
      }
      setSaved(clean)
      setMode(clean.mode)
      setUrl(clean.url)
      setBypass(clean.bypass)
    }, (err) => {
      if (seq !== epochRef.current) return
      if (next.mode !== 'custom') setMode(saved?.mode ?? 'system')
      const msg = String(err?.message ?? '')
      if (/invalid|required|unsupported|port|host|protocol|character|path/iu.test(msg)) setError(t('Invalid proxy address'))
      else setError(t('Could not save. Try again.'))
    }).finally(() => {
      if (seq === epochRef.current) setBusy(false)
    })
  }

  const pickMode = (nextMode) => {
    setMode(nextMode)
    setError('')
    if (nextMode === 'custom') {
      if (url.trim() !== '') {
        apply({ mode: 'custom', url: url.trim(), bypass: bypass.trim() })
      } else {
        setTimeout(() => urlInputRef.current?.focus({ preventScroll: true }), 0)
      }
      return
    }
    apply({ mode: nextMode, url: url.trim(), bypass: bypass.trim() })
  }

  const saveCustom = (event) => {
    event?.preventDefault()
    if (busy) return
    if (url.trim() === '') {
      setError(t('Invalid proxy address'))
      urlInputRef.current?.focus({ preventScroll: true })
      return
    }
    apply({ mode: 'custom', url: url.trim(), bypass: bypass.trim() })
  }

  const dirty = saved === null
    || saved.mode !== 'custom'
    || saved.url !== url.trim()
    || saved.bypass !== bypass.trim()

  return h(SetSection, { title: t('Network'), className: 'bt-set-network', settingId: 'network-proxy' },
    h(SetRow, { label: t('Proxy') },
      h(Choice, { label: t('Proxy'), value: mode, options: PROXY_OPTIONS, pick: pickMode })),
    mode === 'custom' ? h('form', { className: 'bt-set-proxy-form', onSubmit: saveCustom },
      h(SetRow, { label: t('Proxy address') },
        h('input', {
          ref: urlInputRef,
          className: 'bt-input bt-set-proxy-input',
          type: 'text',
          spellCheck: false,
          autoComplete: 'off',
          placeholder: 'http://127.0.0.1:7890',
          'aria-label': t('Proxy address'),
          value: url,
          onChange: (event) => { setUrl(event.target.value); if (error) setError('') },
        })),
      h(SetRow, { label: t('Bypass') },
        h('input', {
          className: 'bt-input bt-set-proxy-input',
          type: 'text',
          spellCheck: false,
          autoComplete: 'off',
          placeholder: 'localhost, 127.0.0.1, .local',
          'aria-label': t('Bypass'),
          value: bypass,
          onChange: (event) => { setBypass(event.target.value); if (error) setError('') },
        })),
      h('div', { className: 'bt-set-proxy-foot' },
        error ? h('span', { className: 'bt-set-hint bt-danger', role: 'alert' }, error) : h('span'),
        h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: busy || !dirty }, t('Save')))) : null,
    mode !== 'custom' && error ? h('div', { className: 'bt-set-note bt-danger', role: 'alert' }, error) : null)
}

// Multiple Bots can hold the Main Bot role at once; clicking any Bot pill toggles it
// (the last remaining Main Bot stays selected). When several are selected, the user can
// pick which one appears as the primary sidebar tile.
function MainBotsSection({ roster, actions, run }) {
  const readOnly = Boolean(roster?.readOnly)
  const mains = (roster.mainBotIds ?? []).map(id => roster.byId[id]).filter(Boolean)
  const first = mains[0]
  const [confirmed, setConfirmed] = useState(null)
  const confirmTimer = useRef(0)
  useEffect(() => () => clearTimeout(confirmTimer.current), [])
  const toggleMain = (bot, isMain) => {
    if (readOnly) return
    const turningOn = !isMain
    void Promise.resolve(run(actions.setMain(bot.id, turningOn))).then((ok) => {
      if (ok === false || !turningOn) return
      clearTimeout(confirmTimer.current)
      setConfirmed(bot.id)
      confirmTimer.current = setTimeout(() => setConfirmed(cur => (cur === bot.id ? null : cur)), 380)
    })
  }
  return h(SetSection, { title: t('Main Bots'), tour: 'main-bot', settingId: 'main-bots' },
    h('div', { className: 'bt-main-bots', role: 'group', 'aria-label': t('Main Bots') },
      roster.bots.map((bot) => {
        const isMain = isMainOf(roster, bot.id)
        const isLastMain = isMain && mains.length <= 1
        return h('button', {
          key: bot.id,
          type: 'button',
          className: 'bt-main-pill',
          'aria-pressed': isMain,
          'data-confirm': confirmed === bot.id ? '' : undefined,
          disabled: isLastMain || readOnly,
          title: isLastMain ? t('Keep at least one Main Bot') : undefined,
          onClick: () => toggleMain(bot, isMain),
        },
        h(BotAvatar, { bot, size: 22, badge: false, live: false }),
        h('span', { className: 'bt-main-pill-name' }, bot.name),
        h('span', { key: isMain ? 'on' : 'off', className: 'bt-main-pill-mark', 'aria-hidden': true }, isMain ? h(CheckIcon) : h(PlusIcon)))
      })),
    mains.length > 1 ? h(SetRow, { label: t('Primary tile') },
      h(SelectMenu, {
        'aria-label': t('Primary tile'),
        value: first?.id ?? '',
        disabled: readOnly,
        options: mains.map(bot => ({ value: bot.id, label: bot.name })),
        onChange: id => { if (!readOnly && id && id !== first?.id) void run(actions.setMain(id, true, { primary: true })) },
      })) : null)
}

const RECYCLE_BIN_DAY_MS = 24 * 60 * 60 * 1000
const RECYCLE_BIN_RETENTION_CHOICES = [30, 14, 7]

function deletedAgoText(deletedAt, now) {
  if (!Number.isFinite(deletedAt)) return t('Deletion date unknown')
  const elapsedMs = Math.max(0, now - deletedAt)
  const hours = Math.floor(elapsedMs / (60 * 60 * 1000))
  if (hours < 1) return t('Deleted just now')
  if (hours < 24) return t('Deleted {count}h ago', { count: hours })
  const days = Math.floor(hours / 24)
  return t('Deleted {count}d ago', { count: days })
}

function daysLeftText(deletedAt, retentionDays, now) {
  if (!Number.isFinite(deletedAt)) return ''
  const remainingMs = (deletedAt + retentionDays * RECYCLE_BIN_DAY_MS) - now
  if (remainingMs <= 0) return t('Expiring soon')
  const days = Math.ceil(remainingMs / RECYCLE_BIN_DAY_MS)
  if (days <= 1) return t('1 day left')
  return t('{count} days left', { count: days })
}

function RecentlyDeletedSection({ roster, actions, run }) {
  const readOnly = Boolean(roster?.readOnly)
  const deleted = roster.deletedBots ?? []
  const rawDays = roster.prefs?.deletedBotRetentionDays
  const retentionDays = Number.isInteger(rawDays) && rawDays >= 1 && rawDays <= 365 ? rawDays : 30
  const [confirmAction, setConfirmAction] = useState(null)
  const [pendingRetention, setPendingRetention] = useState(null)
  const [busy, setBusy] = useState(null)
  const deletedGenOf = entry => (Number.isFinite(entry?.deletedAt) ? entry.deletedAt : undefined)
  const sameDeletedGen = (a, b) => a?.id === b?.id && deletedGenOf(a) === deletedGenOf(b)
  const liveEmptyEntries = confirmAction?.kind === 'empty'
    ? confirmAction.entries.filter(target => deleted.some(item => sameDeletedGen(item, target)))
    : []
  useEffect(() => {
    if (confirmAction === null) return
    if (confirmAction.kind === 'empty' && liveEmptyEntries.length === 0) {
      setConfirmAction(null)
    } else if (confirmAction.kind === 'purge' && !deleted.some(item => sameDeletedGen(item, confirmAction.entry))) {
      setConfirmAction(null)
    }
  }, [confirmAction, deleted, liveEmptyEntries.length])
  const retentionOptions = useMemo(() => {
    const daysList = RECYCLE_BIN_RETENTION_CHOICES.includes(retentionDays)
      ? RECYCLE_BIN_RETENTION_CHOICES
      : [retentionDays, ...RECYCLE_BIN_RETENTION_CHOICES]
    return daysList.map(days => ({ value: String(days), label: t('Keep {days} days', { days }) }))
  }, [retentionDays])
  const now = Date.now()
  const expiringEntriesFor = (days, at) => {
    const cutoff = at - days * RECYCLE_BIN_DAY_MS
    return deleted
      .filter(entry => Number.isFinite(entry.deletedAt) && entry.deletedAt <= cutoff)
      .map(entry => ({ id: entry.id, deletedAt: entry.deletedAt }))
  }
  const livePendingEntries = useMemo(() => {
    if (pendingRetention === null) return []
    const localEntries = expiringEntriesFor(pendingRetention.days, now)
    const hostEntries = (Array.isArray(pendingRetention.entries) ? pendingRetention.entries : [])
      .filter(target => deleted.some(item => sameDeletedGen(item, target)))
    const seen = new Set()
    const merged = []
    for (const item of [...hostEntries, ...localEntries]) {
      const key = `${item.id}\0${item.deletedAt ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(item)
    }
    return merged
  }, [pendingRetention, deleted, now])
  const livePendingCount = livePendingEntries.length
  useEffect(() => {
    if (pendingRetention === null) return
    if (pendingRetention.days === retentionDays || livePendingCount === 0) {
      setPendingRetention(null)
    }
  }, [pendingRetention, retentionDays, livePendingCount])
  const applyRetention = (nextDays, confirmedEntries) => {
    if (readOnly || busy !== null) return
    setConfirmAction(null)
    setPendingRetention(null)
    setBusy('retention')
    const payload = nextDays < retentionDays
      ? { deletedBotRetentionDays: nextDays, confirmedExpiredEntries: confirmedEntries ?? [] }
      : { deletedBotRetentionDays: nextDays }
    void Promise.resolve(run(actions.setPrefs(payload).then((res) => {
      const cleanup = res?.recycleBinCleanup
      if (cleanup?.requiresConfirmation === true && Array.isArray(cleanup.expiringEntries) && cleanup.expiringEntries.length > 0) {
        setPendingRetention({ days: nextDays, entries: cleanup.expiringEntries })
        return
      }
      if (cleanup?.failed === true) {
        actions.notice?.(t('Retention period saved, but some expired Bots could not be deleted now. They remain in Recently deleted.'), { tone: 'info' })
      } else if (cleanup?.skipped > 0 && cleanup?.staged > 0) {
        actions.notice?.(
          t('Retention period saved. {skipped} expired Bot(s) remain in Recently deleted, and {staged} removed Bot(s) are still finishing memory cleanup in the background.', { skipped: cleanup.skipped, staged: cleanup.staged }),
          { tone: 'info' },
        )
      } else if (cleanup?.skipped > 0) {
        actions.notice?.(
          cleanup.skipped === 1
            ? t('Retention period saved. 1 expired Bot could not be deleted now and remains in Recently deleted.')
            : t('Retention period saved. {count} expired Bots could not be deleted now and remain in Recently deleted.', { count: cleanup.skipped }),
          { tone: 'info' },
        )
      } else if (cleanup?.staged > 0) {
        actions.notice?.(
          cleanup.staged === 1
            ? t('Retention period saved. 1 expired Bot was removed from Recently deleted, and its archived memory cleanup is finishing in the background.')
            : t('Retention period saved. {count} expired Bots were removed from Recently deleted, and their archived memory cleanup is finishing in the background.', { count: cleanup.staged }),
          { tone: 'info' },
        )
      }
    }))).finally(() => setBusy(null))
  }
  const handleRestore = (entry) => {
    if (readOnly || busy !== null) return
    setConfirmAction(null)
    setPendingRetention(null)
    setBusy(`restore:${entry.id}`)
    void Promise.resolve(run(actions.restoreBot(entry.id, deletedGenOf(entry)).then((restored) => {
      actions.notice?.(formatRestoredBotToast(restored, entry.name), { tone: 'info' })
    }))).finally(() => setBusy(null))
  }
  const confirmPurgeNow = (entry) => {
    if (readOnly || busy !== null) return
    setConfirmAction(null)
    setBusy(`purge:${entry.id}`)
    void Promise.resolve(run(actions.purgeDeletedBot(entry.id, deletedGenOf(entry)))).finally(() => setBusy(null))
  }
  const confirmEmptyNow = () => {
    if (readOnly || busy !== null || liveEmptyEntries.length === 0) return
    const entriesToEmpty = [...liveEmptyEntries]
    setConfirmAction(null)
    setBusy('empty')
    void Promise.resolve(run(actions.emptyDeletedBots(entriesToEmpty))).finally(() => setBusy(null))
  }
  const headerActions = h('div', { className: 'bt-la-sec-actions bt-trash-head-actions' },
    h(SelectMenu, {
      'aria-label': t('Retention period'),
      value: String(retentionDays),
      disabled: readOnly || busy !== null,
      options: retentionOptions,
      onChange: (value) => {
        const nextDays = Number(value)
        if (readOnly || busy !== null || !Number.isInteger(nextDays) || nextDays === retentionDays) return
        if (nextDays < retentionDays) {
          const expiring = expiringEntriesFor(nextDays, Date.now())
          if (expiring.length > 0) {
            setConfirmAction(null)
            setPendingRetention({ days: nextDays, entries: expiring })
            return
          }
          applyRetention(nextDays, [])
          return
        }
        applyRetention(nextDays)
      },
    }),
    deleted.length > 0 ? h('button', {
      type: 'button',
      className: 'bt-soft bt-soft-sm bt-danger-btn',
      disabled: readOnly || busy !== null,
      onClick: () => {
        if (readOnly || busy !== null) return
        setPendingRetention(null)
        setConfirmAction({
          kind: 'empty',
          entries: deleted.map(item => ({ id: item.id, ...(Number.isFinite(item.deletedAt) ? { deletedAt: item.deletedAt } : {}) })),
        })
      },
    }, t('Empty bin')) : null)
  const title = deleted.length > 0 ? t('Recently deleted · {count}', { count: deleted.length }) : t('Recently deleted')
  return h(SetSection, { title, action: headerActions, settingId: 'recently-deleted-bots' },
    confirmAction !== null ? h(Dialog, {
      open: true,
      variant: 'confirm',
      scrim: 'blur',
      size: 'sm',
      ariaLabelledBy: 'bt-trash-confirm-title',
      onClose: () => { if (busy === null) setConfirmAction(null) },
      className: 'bt-trash-confirm-dialog',
    },
      h('h3', { id: 'bt-trash-confirm-title', className: 'bt-trash-confirm-title' },
        confirmAction.kind === 'empty'
          ? t('Empty Recently deleted?')
          : t('Permanently delete {name}?', { name: confirmAction.entry.name })),
      h('p', { className: 'bt-set-hint bt-trash-confirm-body' },
        confirmAction.kind === 'empty'
          ? (liveEmptyEntries.length === 1
            ? t('This permanently removes 1 Bot in Recently deleted and its archived memory. This cannot be undone.')
            : t('This permanently removes all {count} Bots in Recently deleted and their archived memory. This cannot be undone.', { count: liveEmptyEntries.length }))
          : t('This permanently removes {name}, its archived memory, and saved settings. This cannot be undone.', { name: confirmAction.entry.name })),
      h('div', { className: 'bt-trash-confirm-actions' },
        h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          disabled: busy !== null,
          onClick: () => setConfirmAction(null),
        }, t('Cancel')),
        h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm bt-danger-btn',
          disabled: readOnly || busy !== null,
          onClick: confirmAction.kind === 'empty' ? confirmEmptyNow : () => confirmPurgeNow(confirmAction.entry),
        }, confirmAction.kind === 'empty' ? t('Empty bin') : t('Delete forever')))) : null,
    pendingRetention !== null && livePendingCount > 0 ? h('div', { className: 'bt-set-row bt-trash-row' },
      h('div', { className: 'bt-set-copy' },
        h('span', { className: 'bt-set-hint bt-trash-meta' },
          livePendingCount === 1
            ? t('Keeping {days} days will permanently delete 1 Bot now.', { days: pendingRetention.days })
            : t('Keeping {days} days will permanently delete {count} Bots now.', { days: pendingRetention.days, count: livePendingCount }))),
      h('div', { className: 'bt-set-control bt-trash-actions' },
        h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          disabled: readOnly || busy !== null,
          onClick: () => setPendingRetention(null),
        }, t('Cancel')),
        h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm bt-danger-btn',
          disabled: readOnly || busy !== null,
          onClick: () => {
            const currentEntries = expiringEntriesFor(pendingRetention.days, Date.now())
            const seen = new Set(livePendingEntries.map(item => `${item.id}\0${item.deletedAt ?? ''}`))
            const newlyExpired = currentEntries.filter(item => !seen.has(`${item.id}\0${item.deletedAt ?? ''}`))
            if (newlyExpired.length > 0) {
              setPendingRetention({ days: pendingRetention.days, entries: [...livePendingEntries, ...newlyExpired] })
              return
            }
            applyRetention(pendingRetention.days, livePendingEntries)
          },
        }, t('Confirm')))) : null,
    deleted.length === 0
      ? h('div', { className: 'bt-set-row bt-trash-row' },
          h('div', { className: 'bt-set-copy' },
            h('span', { className: 'bt-set-hint bt-trash-meta' },
              t('No recently deleted Bots. Deleted Bots stay here for {days} days before permanent removal.', { days: retentionDays }))))
      : deleted.map((entry) => {
          const isPrivate = entry.private === true
          const detail = [
            deletedAgoText(entry.deletedAt, now),
            daysLeftText(entry.deletedAt, retentionDays, now),
            isPrivate ? t('Folder stays closed until restored') : t('Instructions, memory, and chats saved'),
          ].filter(Boolean).join(' · ')
          return h('div', { key: entry.id, className: 'bt-set-row bt-trash-row' },
            h('div', { className: 'bt-set-copy' },
              h('div', { className: 'bt-trash-title' },
                h('span', { className: 'bt-row-title' }, entry.name),
                isPrivate ? h('span', { className: 'bt-tag' }, t('Private')) : null),
              h('span', { className: 'bt-set-hint bt-trash-meta' }, detail)),
            h('div', { className: 'bt-set-control bt-trash-actions' },
              h('button', {
                type: 'button',
                className: 'bt-soft bt-soft-sm bt-trash-restore',
                disabled: readOnly || busy !== null,
                onClick: () => handleRestore(entry),
              }, t('Restore')),
              h('button', {
                type: 'button',
                className: 'bt-soft bt-soft-sm bt-trash-purge bt-danger',
                disabled: readOnly || busy !== null,
                onClick: () => {
                  if (readOnly || busy !== null) return
                  setPendingRetention(null)
                  setConfirmAction({ kind: 'purge', entry })
                },
              }, t('Delete forever'))))
        }))
}

function BotsPage({ roster, actions, run }) {
  const readOnly = Boolean(roster?.readOnly)
  const newBotBtn = h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', 'data-tour': 'new-bot', disabled: readOnly, onClick: () => actions.openSettings('bots', 'new') }, h(PlusIcon), t('New Bot'))
  return [
    h(MainBotsSection, { key: 'main', roster, actions, run }),
    h(SetSection, { key: 'bots', action: newBotBtn, tour: 'bot-list' },
      roster.bots.map(bot => h('button', { key: bot.id, type: 'button', className: 'bt-set-row', onClick: () => actions.openSettings('bots', bot.id) },
        h('span', { className: 'bt-set-bot' },
          h(BotAvatar, { bot, size: 28, badge: false, live: false }),
          h('span', { className: 'bt-row-title' }, bot.name),
          bot.engine ? h(AgentBadge, { engine: bot.engine }) : null,
          bot.role ? h('span', { className: 'bt-tag' }, bot.role) : null,
          isMainOf(roster, bot.id) ? h('span', { className: 'bt-tag' }, t('Main Bot')) : null,
          bot.hidden && !isMainOf(roster, bot.id) ? h('span', { className: 'bt-tag' }, t('Hidden')) : null,
          bot.private === true ? h('span', { className: 'bt-tag' }, t('Private')) : null,
          bot.blocked !== undefined ? h('span', { className: 'bt-tag', 'data-tone': 'warn' }, t('Needs fix')) : null),
        h('span', { className: 'bt-set-hint bt-set-bot-model' }, modelLine(bot, roster)),
        h('span', { className: 'bt-chevron' }, h(ChevronRightIcon))))),
    h(RecentlyDeletedSection, { key: 'deleted', roster, actions, run }),
    h(KeptPrivateSection, { key: 'kept', roster, actions, run, Section: SetSection, Row: SetRow }),
  ]
}

function GroupsPage({ roster, actions, run, onDismissTour, onLocalSubview = null }) {
  const readOnly = Boolean(roster?.readOnly)
  const [creating, setCreating] = useState(false)
  useEffect(() => {
    if (!onLocalSubview) return undefined
    onLocalSubview('groups', creating)
    return () => onLocalSubview('groups', false)
  }, [onLocalSubview, creating])
  const newGroupBtn = creating ? null : h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', 'data-tour': 'new-group', disabled: readOnly || roster.bots.length < 2, title: roster.bots.length < 2 ? t('A group chat needs at least two Bots') : undefined, onClick: () => { onDismissTour?.(); setCreating(true) } }, h(PlusIcon), t('Create group chat'))
  return [
    creating ? h(NewGroupForm, { key: 'create', roster, actions, run, onCancel: () => setCreating(false), onCreated: room => actions.openSettings('groups', room.id) }) : null,
    h(SetSection, { key: 'groups', title: t('Group chats · {count}', { count: roster.rooms.length }), action: newGroupBtn, tour: 'group-list' },
      roster.rooms.map((room) => {
            const admin = roster.byId[room.admin]
            return h('button', { key: room.id, type: 'button', className: 'bt-set-row', onClick: () => actions.openSettings('groups', room.id) },
              h('span', { className: 'bt-set-bot' },
                h(RoomAvatar, { room, roster, size: 28 }),
                h('span', { className: 'bt-row-title' }, room.name),
                h('span', { className: 'bt-tag' }, t('{count} members', { count: room.members.length })),
                admin ? h('span', { className: 'bt-tag bt-tag-admin' }, h(AdminStar), admin.name) : null,
                room.hidden ? h('span', { className: 'bt-tag' }, t('Hidden')) : null),
              h('span', { className: 'bt-chevron' }, h(ChevronRightIcon)))
          })),
  ]
}

// A page that throws while it renders shows a line in its place. Uncaught, the
// error takes down the plugin's whole overlay, and no dialog opens again until
// the window reloads. The page's key resets it; Usage stays mounted, so its
// boundary resets when the shown page changes.
export class PageBoundary extends Component {
  state = { failed: false, reset: this.props.reset }
  static getDerivedStateFromError() { return { failed: true } }
  static getDerivedStateFromProps(props, state) {
    return props.reset === state.reset ? null : { failed: false, reset: props.reset }
  }
  componentDidCatch(error) { console.error('ds-bot: a settings page failed', error); noteClientError('settings-page', error) }
  render() { return this.state.failed ? h('div', { className: 'bt-error', role: 'alert' }, t('This page could not be shown.')) : this.props.children }
}

/**
 * Where an `openSettings(page, id)` leads: the page, and what is open one level into it.
 * Old names and the engine's own section ids still find their place.
 */
export function settingsRoute({ page, id = null, roster, actions, dsh }) {
  const available = settingsPageAvailable({ actions, dsh })
  const has = section => hasSection(dsh, section)
  const text = typeof id === 'string' ? id : ''
  const [rawSection, rawSub] = text !== '' && (page === 'dsh' || page === 'plugins') ? text.split(':', 2) : [id, undefined]
  const account = has('account') && page === 'dsh' && rawSection === 'account'
  const webSearch = has('web-search') && (
    (page === 'dsh' && (rawSection === 'web-search' || (rawSection === 'plugins' && rawSub === 'web-search')))
    || (page === 'plugins' && rawSection === 'dsh' && rawSub === 'web-search'))
  const oldDiagnostics = has('engine-diagnostics') && DIAGNOSTIC_TARGETS.has(rawSub)
    && ((page === 'plugins' && rawSection === 'dsh') || (page === 'dsh' && rawSection === 'plugins'))
  const diagnostics = oldDiagnostics || (has('engine-diagnostics') && page === 'plugins' && rawSection === 'diagnostics')
  const engine = !webSearch && !oldDiagnostics && has('plugins') && rawSection === (page === 'dsh' ? 'plugins' : 'dsh') && (page === 'dsh' || page === 'plugins')
  const resolved = account ? 'account' : webSearch ? 'web-search' : engine || oldDiagnostics ? 'plugins'
    : ALIASES[page] ?? (page === 'models' && !available('models') ? 'bot-models' : page)
  // A DSH page is `dsh` with its section id; one no longer registered falls back to Overview.
  const section = resolved === 'dsh' ? dshPages(dsh).find(row => row.id === rawSection) : undefined
  const shown = section ? 'dsh' : PAGES.has(resolved) && available(resolved) ? resolved : 'overview'
  // A Bot or group deleted while its form is open leaves its page on the list.
  const creatingBot = shown === 'bots' && id === 'new'
  const bot = shown === 'bots' && id && !creatingBot ? roster.byId[id] : undefined
  const room = shown === 'groups' && id ? roster.roomsById[id] : undefined
  // One model provider's page, or the page that adds one, one level into Models.
  const provider = shown === 'models' && /^(?:add|custom|(?:provider|new):.+)$/.test(text) ? text : null
  // One connector's detail page or the custom MCP server form, one level into Connectors.
  const rawConnector = shown === 'connectors' && (text === 'custom' || /^app:./.test(text)) ? text : null
  const connectorAppId = rawConnector?.startsWith('app:') ? rawConnector.slice(4) : null
  const connectorEntry = connectorAppId && connectorAppId !== 'mail'
    ? (roster?.connectors?.connectors ?? []).find(entry => entry.id === connectorAppId)
    : null
  const connector = rawConnector && (!connectorAppId || connectorAppId === 'mail' || connectorEntry)
    ? rawConnector
    : null
  return {
    shown, id, section, creatingBot, bot, room, provider, connector, connectorEntry, engine: engine && shown === 'plugins',
    sub: rawSub, diagnostics: diagnostics ? rawSub ?? '' : null,
    depth: bot || creatingBot || room || provider || connector || (engine && shown === 'plugins') ? 1 : 0,
  }
}

/**
 * One page. `id` is what the page was asked for: a schedule, a model preset, one app.
 * @param {string} page
 * @param {string | null} id
 * @param {any} env - roster, actions, run, dsh, useUpdate, close and the page requests that go with a search hit
 */
export function settingsPage(page, id, env) {
  const { roster, actions, run, dsh, useUpdate, close, deviceSaves = 0 } = env
  const readOnly = Boolean(roster?.readOnly)
  const parts = { Section: SetSection, Row: SetRow }
  const enginePlugins = hasSection(dsh, 'plugins') ? () => actions.openSettings('plugins', 'dsh') : null
  switch (page) {
    case 'account': return [
      typeof actions.cloudAuthStatus === 'function' ? h(CloudAccountPage, { key: 'cloud', roster, actions, ...parts }) : null,
      hasSection(dsh, 'account') ? h('div', { key: 'engine', className: 'bt-dsh-section', 'data-tour': 'account-dsh' }, dsh.renderSlot('settings.section', { close, openModels: () => actions.openSettings('models') }, { only: 'account' })) : null,
    ]
    case 'general': return h(GeneralPage, { roster, actions, run, dsh, openAdvanced: env.openAdvanced, deviceSaves })
    case 'voice': return h(VoiceSettingsPage, { key: roster.modelsKey ?? '', roster, actions, run, ...parts, Segmented, SelectMenu, readOnly })
    case 'shortcuts': return h(ShortcutsPage, { roster, actions, surfaceMode: dsh?.surfaceMode ?? 'bot', ...parts, resetFilterToken: env.resetShortcuts })
    case 'appearance': return h(AppearancePage, { roster, actions, run, ...parts, Choice, Switch, ownWindow: dsh?.ownWindow ?? (dsh === undefined), dshRows: lookRows(dsh), openMoreColors: env.openMoreColors })
    case 'models': return h(ProvidersPage, { actions, roster, Section: SetSection })
    case 'local-agents': return h(LocalAgentsPage, { run, ...parts, readOnly, onDismissTour: env.dismissTour, onLocalSubview: env.onLocalSubviewChange })
    // A preset opens the page afresh each time search offers it.
    case 'bot-models': return h(BotModelsPage, { key: env.requestKey ?? id ?? 'bot-models', roster, actions, run, Section: SetSection, preset: id })
    // It reads the DeepSeek key once; a key saved under Providers changes the catalog's key.
    case 'deepseek-services': return h(DeepSeekServicesPage, {
      key: roster.modelsKey ?? '', actions, run, ...parts, Switch, Segmented, readOnly,
      onOpenWebSearch: hasSection(dsh, 'web-search') ? () => actions.openSettings('web-search') : enginePlugins ? () => actions.openSettings('plugins', 'dsh:web-search') : undefined,
      openEnginePlugins: enginePlugins,
    })
    case 'bots': return h(BotsPage, { roster, actions, run })
    case 'groups': return h(GroupsPage, { roster, actions, run, onDismissTour: env.dismissTour, onLocalSubview: env.onLocalSubviewChange })
    case 'schedules': return h(SchedulesPage, { key: env.requestKey ?? id ?? 'schedules', roster, actions, start: id ?? undefined, onDismissTour: env.dismissTour, onLocalSubview: env.onLocalSubviewChange })
    case 'connectors': return h(ConnectorsPage, { roster, actions, only: env.only, routeStateRef: env.connectorStateRef, onDismissTour: env.dismissTour, onLocalSubview: env.onLocalSubviewChange })
    case 'plugins': return h(PluginsPage, {
      roster, actions, viewCache: env.pluginsView, only: env.only, ...parts,
      initialFilter: id === 'browser' ? 'browser' : null,
      ownWindow: dsh?.ownWindow,
      openEnginePlugins: enginePlugins,
      onDismissTour: env.dismissTour,
      onLocalSubview: env.onLocalSubviewChange,
      windowPlugins: dsh?.ownWindow === true && hasSection(dsh, 'plugins') ? dsh.renderSlot('settings.section', { close, onlyWindowPlugins: true }, { only: 'plugins' }) : null,
      engineDiagnostics: hasSection(dsh, 'engine-diagnostics') ? dsh.renderSlot('settings.section', { close, subTarget: env.diagnostics ?? null, openToken: env.diagnosticsToken ?? 0 }, { only: 'engine-diagnostics' }) : null,
    })
    case 'im': return h(ImPage, { roster, actions, only: env.only, onDismissTour: env.dismissTour, onLocalSubview: env.onLocalSubviewChange })
    case 'phone': return h(PhonePage, { roster, actions, ...parts })
    case 'api': return h(ApiPage, { roster, actions, ...parts })
    case 'computer': return h(ComputerPage, { roster, actions, run, ...parts, Switch })
    case 'browser': return h(BrowserPage, { roster, actions, run, ...parts, onDismissTour: env.dismissTour, onLocalSubview: env.onLocalSubviewChange })
    case 'web-search': {
      if (!hasSection(dsh, 'web-search')) return null
      const pane = dsh.renderSlot('settings.section', { close }, { only: 'web-search' })
      return pane ? h('div', { className: 'bt-dsh-section', 'data-tour': 'web-search-pane' }, pane) : null
    }
    case 'capabilities': return h(CapabilitiesPage, { roster, actions, run, onDismissTour: env.dismissTour, onLocalSubview: env.onLocalSubviewChange })
    case 'secrets': return h(SecretsPage, { roster, actions, run, Section: SetSection, onDismissTour: env.dismissTour, onLocalSubview: env.onLocalSubviewChange })
    case 'usage': return h(UsagePage, { roster, actions, focusId: id })
    case 'privacy': return h(PrivacyPage, { key: deviceSaves, actions, run, ...parts, readOnly })
    case 'feedback': return h(FeedbackPage, { actions, run, ...parts })
    case 'about': return h(AboutPage, { useUpdate, roster, actions, run, ...parts, Switch, onStartTour: env.startTour, inlineFeedback: Boolean(env.inlineFeedback) })
    default: return null
  }
}

/** The page a route leads to, or what is open one level into it. */
export function settingsRoutePage(route, env) {
  const { roster, actions, run, dsh, close } = env
  const { bot, room, section, provider } = route
  if (section) return h('div', { className: 'bt-dsh-section', 'data-page': section.id }, dsh.renderSlot('settings.section', { close, subTarget: route.sub, openModels: () => actions.openSettings('models') }, { only: section.id }))
  if (route.engine) return h('div', { className: 'bt-dsh-section' }, dsh.renderSlot('settings.section', { close, subTarget: route.sub, jump: env.jump }, { only: 'plugins' }))
  if (route.creatingBot) return h('div', { className: 'bt-settings-form' }, h(CreateBot, { roster, actions, inline: true, onBack: () => actions.openSettings('bots'), onCreated: created => actions.openSettings('bots', created.id) }))
  if (provider) return h(ProviderPage, { key: provider, route: provider, actions, roster })
  if (route.connector) return h(ConnectorsPage, { key: route.connector, route: route.connector, routeStateRef: env.connectorStateRef, actions, roster })
  if (bot) return h('div', { className: 'bt-settings-form' }, h(BotSettingsForm, { key: bot.id, bot, roster, actions, run }))
  if (room) return h('div', { className: 'bt-settings-form' }, h(GroupSettingsForm, { key: room.id, room, roster, actions, run }))
  return settingsPage(route.shown, route.shown === 'groups' || route.shown === 'bots' ? null : route.id, {
    ...env,
    diagnostics: route.diagnostics,
    ...(route.diagnostics !== null ? { diagnosticsToken: env.diagnosticsToken || env.jump || 1 } : {}),
  })
}
