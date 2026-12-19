// What the Settings input can change by itself (docs/plans/2026-12-18-settings-intent.md):
// each control knows its current value, how it is drawn and how it is saved. A setting
// without a control here is a place to go, opened on its own settings page.
import { FONT_SIZE, LINE_HEIGHT, readAppearance } from '../shared/appearance.js'
import { acceptValue } from '../shared/settings-intent.js'
import { detectSecrets } from '../shared/secret-mask.js'
import { isLocalRoute } from './agent-routes.js'
import { runningEnterMode } from './enter-key.js'
import { t } from './i18n.js'
import { settingEntries, searchHits } from './settings-palette.js'
import { effectsOf, flatWidthOf, layoutOf, MESSAGE_WIDTH, moveBasics, thinkingShown, themesOf, widthOf } from './themes.js'

// How many rows a half-typed sentence may bring up; a finished request shows all it needs.
const PREVIEW_ROWS = 5
const CLAUSE = /[\n,;，、；。]+|\s+(?:and|then)\s+|(?:然后|并且|同时|另外|再把|顺便)/i

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
// Parts of one save: nested groups (`appearance`, `memoryLimits`) merge field by field.
export function mergeParts(parts) {
  const out = {}
  for (const part of parts) {
    for (const [key, value] of Object.entries(part)) out[key] = isObject(value) && isObject(out[key]) ? { ...out[key], ...value } : value
  }
  return out
}

// The colors of the theme in use, for the mode on screen. A built-in theme stays as it is:
// the first change puts a copy in use, and setting the old colors again drops that copy.
const THEME_COLORS = { bg: ['colors-bg', 'Background color'], text: ['colors-text', 'Text color'], sidebar: ['colors-sidebar', 'Sidebar'], bubble: ['colors-bubble', 'Bubble'], card: ['colors-card', 'Card'], user: ['colors-user-bubble', 'Your bubble'], userText: ['colors-user-text', 'Your bubble text'] }
function themeColors({ prefs, themes, mode, actions }) {
  const id = themes[prefs.theme] ? prefs.theme : 'deepseek'
  const theme = themes[id]
  let copy
  return {
    key: 'theme-colors',
    save: (changes) => {
      const picked = Object.assign({}, ...changes)
      let colors = theme[mode]
      const basics = Object.fromEntries(['bg', 'text'].filter(key => picked[key]).map(key => [key, picked[key]]))
      if (Object.keys(basics).length > 0) colors = moveBasics(colors, basics)
      // A color set on its own is where the background and text move it from next time.
      if (Object.keys(picked).some(key => key !== 'bg' && key !== 'text')) {
        const { base: _base, ...rest } = colors
        colors = { ...rest, ...picked }
      }
      if (!theme.own && Object.keys(picked).every(key => picked[key] === theme[mode][key])) {
        return actions.setPrefs({ theme: id, ...(copy ? { themes: { [copy]: null } } : {}) })
      }
      if (!theme.own) copy ??= `my-${Date.now().toString(36)}`
      const label = theme.own ? theme.label : t('{name} (mine)', { name: t(theme.label) })
      const next = { label, light: { ...theme.light }, dark: { ...theme.dark }, [mode]: colors }
      return actions.setPrefs({ themes: { [copy ?? id]: next }, theme: copy ?? id })
    },
  }
}

/**
 * Every control the input can draw right now, by id. Ids are the search entries' own.
 * `device` holds what lives outside the team's settings and is read once the window opens:
 * the computer's proxy, its notifications, the app's updates and what it may report.
 * @param {{ roster: any, actions: any, dsh?: any, dark?: boolean, device?: { proxy?: { value: any, save: Function } | null, notify?: { on: boolean, save: Function } | null, telemetry?: { value: any, save: Function } | null, updates?: any } }} context
 * @returns {Map<string, any>}
 */
export function settingControls({ roster, actions, dsh, dark = false, device = {} }) {
  const { proxy = null, notify = null, telemetry = null, updates = null } = device
  const ownWindow = dsh?.ownWindow ?? (dsh === undefined)
  const prefs = roster.prefs ?? {}
  const look = readAppearance(prefs.appearance)
  const controls = new Map()
  const add = (id, label, group, control) => controls.set(id, { id, label: t(label), source: label, group, ...control })
  const prefsBatch = { key: 'prefs', save: parts => actions.setPrefs(mergeParts(parts)) }
  const pref = (id, label, group, control, part) => add(id, label, group, { ...control, part, batch: prefsBatch })
  const appearance = (id, label, control, field) => pref(id, label, 'Appearance', control, value => ({ appearance: { [field]: value } }))

  if (ownWindow) {
    appearance('color-mode', 'Color mode', { kind: 'choice', value: look.mode ?? 'system', options: [['light', t('Light mode')], ['dark', t('Dark mode')], ['system', t('System')]], recolors: true }, 'mode')
    appearance('font-size', 'Font size', { kind: 'number', value: look.fontSize ?? FONT_SIZE.initial, min: FONT_SIZE.min, max: FONT_SIZE.max, step: 1 }, 'fontSize')
    appearance('line-height', 'Line height', { kind: 'number', value: look.lineHeight ?? LINE_HEIGHT.initial, min: LINE_HEIGHT.min, max: LINE_HEIGHT.max, step: 0.05, format: value => value.toFixed(2) }, 'lineHeight')
    if (look.background === undefined) appearance('window-material', 'Window material', { kind: 'switch', value: look.material !== false }, 'material')
  }
  const themes = themesOf(prefs)
  pref('theme-picker', 'Theme', 'Appearance', {
    kind: 'choice', value: themes[prefs.theme] ? prefs.theme : 'deepseek', recolors: true,
    options: Object.entries(themes).map(([id, theme]) => [id, theme.own ? theme.label : t(theme.label)]), themes,
  }, theme => ({ theme }))
  pref('accent', 'Accent', 'Appearance', { kind: 'color', value: prefs.accent ?? null, nullable: true, recolors: true, fallback: themes[prefs.theme]?.light.accent ?? themes.deepseek.light.accent, swatches: true }, accent => ({ accent }))
  const mode = dark ? 'dark' : 'light'
  const colorsBatch = themeColors({ prefs, themes, mode, actions })
  for (const [key, [id, label]] of Object.entries(THEME_COLORS)) {
    const value = (themes[prefs.theme] ?? themes.deepseek)[mode][key]
    if (value) add(id, label, 'Theme colors', { kind: 'color', value, fallback: value, recolors: true, part: color => ({ [key]: color }), batch: colorsBatch })
  }
  appearance('density', 'Density', { kind: 'choice', value: look.density ?? 'standard', options: [['compact', t('Compact')], ['standard', t('Standard')], ['roomy', t('Roomy')]] }, 'density')
  appearance('ui-font', 'Interface font', { kind: 'text', value: look.uiFont ?? null, nullable: true }, 'uiFont')
  appearance('code-font', 'Code font', { kind: 'text', value: look.codeFont ?? null, nullable: true }, 'codeFont')
  const layout = layoutOf(prefs)
  const percent = value => `${value}%`
  pref('layout', 'Message layout', 'Appearance', { kind: 'choice', value: layout, options: [['bubble', t('Bubble')], ['flat', t('Flat')]] }, value => ({ layout: value }))
  pref('bubble-width', 'Bubble width', 'Appearance', { kind: 'number', value: widthOf(prefs), ...MESSAGE_WIDTH, format: percent }, width => ({ width }))
  if (layout === 'flat') pref('text-width', 'Text width', 'Appearance', { kind: 'number', value: flatWidthOf(prefs), ...MESSAGE_WIDTH, format: percent }, flatWidth => ({ flatWidth }))
  pref('show-thinking', 'Show thinking', 'Appearance', { kind: 'switch', value: thinkingShown(prefs) }, thinking => ({ thinking }))
  pref('interface-motion', 'Interface motion', 'Appearance', { kind: 'choice', value: effectsOf(prefs), options: [['off', t('None')], ['reduced', t('Reduced')], ['full', t('Full')]] }, effects => ({ effects }))
  pref('bot-animation', 'Bot animation', 'Appearance', { kind: 'choice', value: prefs.motion === 'quiet' || prefs.motion === 'lively' ? prefs.motion : 'normal', options: [['quiet', t('Quiet')], ['normal', t('Normal')], ['lively', t('Lively')]] }, motion => ({ motion }))

  if (dsh?.language) {
    add('language', 'Language', 'General', { kind: 'choice', value: dsh.language.value, options: dsh.language.options, part: value => value, batch: { key: 'language', save: ([value]) => dsh.language.save(value) } })
  }
  pref('enter-send', 'Enter sends message', 'General', { kind: 'switch', value: prefs.enterToSend !== false }, enterToSend => ({ enterToSend }))
  if (!(dsh?.items ?? []).some(item => item.id === 'composer-enter')) {
    pref('enter-while-running', 'Enter while running', 'General', { kind: 'choice', value: runningEnterMode(prefs), options: [['queue', t('Queue')], ['steer', t('Steer')]] }, runningEnter => ({ runningEnter }))
  }
  pref('default-model', 'Default model', 'New Bots', { kind: 'model', value: prefs.defaultBotModel ?? null, nullable: true, fallback: roster.defaultModel }, defaultBotModel => ({ defaultBotModel }))
  pref('approval-model', 'Approval model', 'Approvals', { kind: 'model', value: prefs.approvalModel ?? null, nullable: true, fallback: prefs.defaultBotModel ?? roster.defaultModel }, approvalModel => ({ approvalModel }))
  pref('memory', 'Bring up related memory', 'Memory', { kind: 'switch', value: prefs.memoryAutoRecall !== false }, memoryAutoRecall => ({ memoryAutoRecall }))
  if (roster.memoryReviewAvailable === true) {
    pref('memory-review', 'Automatic memory review', 'Memory', { kind: 'switch', value: roster.memoryReview === true }, memoryReview => ({ memoryReview }))
    pref('memory-review-model', 'Automatic memory review model', 'Memory', { kind: 'model', value: prefs.memoryReviewModel ?? null, nullable: true }, memoryReviewModel => ({ memoryReviewModel }))
  }
  if (roster.learningAvailable === true) pref('learning', 'Automatic skill & AGENTS.md suggestions', 'Memory', { kind: 'switch', value: roster.learningEnabled === true }, learning => ({ learning }))
  for (const [scope, label, size] of [['group', 'Group memory size', 12_000], ['bot', 'Bot memory size', 8_000], ['team', 'Team memory size', 4_000]]) {
    pref(`memory-limit-${scope}`, label, 'Memory', { kind: 'number', value: prefs.memoryLimits?.[scope] ?? size, min: 1_000, max: 200_000, step: 1_000 }, value => ({ memoryLimits: { [scope]: value } }))
  }
  pref('background', 'Background commands after (seconds)', 'General', { kind: 'number', value: prefs.backgroundAfterSec ?? 5, min: 0, max: 600, step: 1 }, backgroundAfterSec => ({ backgroundAfterSec }))

  if (proxy) {
    const batch = { key: 'proxy', save: parts => proxy.save(mergeParts(parts)) }
    add('network', 'Proxy', 'Network', { kind: 'choice', value: proxy.value.mode, options: [['system', t('System')], ['custom', t('Custom')], ['direct', t('No proxy')]], part: mode => ({ mode }), batch })
    add('network-proxy-address', 'Proxy address', 'Network', { kind: 'text', value: proxy.value.url || null, placeholder: 'http://127.0.0.1:7890', part: url => ({ url: url ?? '' }), batch, implies: url => (url ? { id: 'network', value: 'custom' } : undefined) })
    add('network-proxy-bypass', 'Bypass', 'Network', { kind: 'text', value: proxy.value.bypass || null, nullable: true, placeholder: 'localhost, 127.0.0.1, .local', part: bypass => ({ bypass: bypass ?? '' }), batch })
  }
  if (roster.computer && typeof actions.computerSetEnabled === 'function') {
    add('computer-enabled', 'Let Bots use the computer', 'Tools', { kind: 'switch', value: roster.computer.enabled === true, part: value => value, batch: { key: 'computer', save: ([on]) => actions.computerSetEnabled(on) } })
  }

  if (notify) add('notifications', 'Notifications', 'General', { kind: 'switch', value: notify.on, part: value => value, batch: { key: 'notify', save: async ([on]) => notify.save(on) } })
  if (typeof updates?.autoUpdate === 'boolean' && typeof actions.setOwnAppAutoUpdate === 'function') {
    add('auto-update', 'Automatic updates', 'Updates', { kind: 'switch', value: updates.autoUpdate, part: value => value, batch: { key: 'auto-update', save: ([on]) => actions.setOwnAppAutoUpdate(on) } })
  }
  if (typeof updates?.channel === 'string' && typeof actions.setOwnAppUpdateChannel === 'function') {
    add('update-channel', 'Update channel', 'Updates', { kind: 'choice', value: updates.channel === 'alpha' ? 'alpha' : 'stable', options: [['stable', t('Stable')], ['alpha', t('Alpha')]], part: value => value, batch: { key: 'update-channel', save: ([channel]) => actions.setOwnAppUpdateChannel(channel) } })
  }
  if (telemetry && telemetry.value.envDisabled !== true) {
    const accepted = telemetry.value.noticeAccepted === true
    // Before the notice was answered, one switch turned on must not turn the other on too.
    const batch = { key: 'telemetry', save: parts => telemetry.save(accepted ? mergeParts(parts) : { usage: false, errors: false, ...mergeParts(parts), noticeAccepted: true }) }
    for (const [field, id, label] of [['usage', 'privacy-usage', 'Anonymous usage statistics'], ['errors', 'privacy-errors', 'Anonymous error reports']]) {
      add(id, label, 'Privacy', { kind: 'switch', value: accepted && telemetry.value[field] === true, part: on => ({ [field]: on }), batch })
    }
  }

  for (const bot of roster.bots ?? []) {
    const profile = { key: `bot:${bot.id}`, save: parts => actions.updateBot(bot.id, mergeParts(parts)) }
    const flags = { key: `flags:${bot.id}`, save: parts => actions.setFlags(bot.id, mergeParts(parts)) }
    const own = (field, label, control) => add(`bot:${bot.id}:${field}`, label, bot.name, { bot, ...control })
    const ref = bot.model ?? bot.appliedModel
    // Moving a Bot on or off a local agent changes more than its model; its own page asks first.
    if (!isLocalRoute(ref)) own('model', 'Model', { kind: 'model', value: ref ?? null, part: model => ({ model }), batch: profile })
    own('name', 'Name', { kind: 'text', value: bot.name, required: true, part: name => ({ name }), batch: profile })
    own('role', 'Label', { kind: 'text', value: bot.role || null, part: role => ({ role: role ?? '' }), batch: profile })
    if (roster.mainBotId !== bot.id) own('pinned', 'Pin', { kind: 'switch', value: bot.pinned === true, part: pinned => ({ pinned }), batch: flags })
    if (!(roster.mainBotIds ?? []).includes(bot.id)) own('hidden', 'Hide from sidebar', { kind: 'switch', value: bot.hidden === true, part: hidden => ({ hidden }), batch: flags })
  }
  return controls
}

// The model refs a "model" control takes: usable model APIs, never a local agent.
export const intentModels = roster => (roster.models ?? []).filter(model => model.needsKey !== true && !isLocalRoute(model.ref))

// A place to go, as the search palette describes it.
const placeId = hit => (hit.kind === 'setting' || hit.kind === undefined ? hit.id : `go:${hit.id}`)

/**
 * Everything the window can show: its controls, every other setting as a place to go, and
 * for each control the page it lives on (`homes`).
 */
export function intentCatalog(context) {
  const controls = settingControls(context)
  const places = new Map()
  const homes = new Map()
  for (const entry of settingEntries(context)) {
    if (controls.has(entry.id)) homes.set(entry.id, entry)
    else if (!places.has(entry.id)) places.set(entry.id, entry)
  }
  for (const bot of context.roster.bots ?? []) places.set(`go:bot:${bot.id}`, { id: `bot:${bot.id}`, kind: 'bot', bot, title: bot.name, meta: t('Bot settings'), page: 'bots', target: bot.id })
  for (const room of context.roster.rooms ?? []) places.set(`go:room:${room.id}`, { id: `room:${room.id}`, kind: 'room', room, title: room.name, meta: t('Group settings'), page: 'groups', target: room.id })
  return { controls, places, homes, models: intentModels(context.roster) }
}

const both = (source, shown) => (source && source !== shown ? `${source} (${shown})` : shown)
/** The catalog as the model reads it. A value that holds a credential (a proxy address with a password) stays here. */
export function intentSpecs({ controls, places }) {
  return [
    ...[...controls.values()].map(({ id, kind, label, source, group, value, options, min, max, step, nullable }) => ({
      id, kind, name: `${group}: ${both(source, label)}`, ...(typeof value === 'string' && holdsSecret(value) ? {} : { value }),
      ...(options ? { options } : {}), ...(kind === 'number' ? { min, max, step } : {}), ...(nullable ? { nullable } : {}),
    })),
    ...[...places].filter(([, hit]) => !hit.isShortcut).map(([id, hit]) => ({ id, kind: 'open', name: hit.kind === 'bot' ? `Bot: ${hit.title}, all settings` : hit.kind === 'room' ? `Group chat: ${hit.title}, settings` : both(hit.label, hit.title) })),
  ]
}

/**
 * What a change brings with it: a proxy address is there to be used, so it switches the
 * proxy to it. Shown and undone like any other change, never done on the side.
 * @param {{ control: any, value: unknown }} change
 */
export function impliedChange({ control, value }, catalog) {
  const next = control.implies?.(value)
  const other = next && catalog.controls.get(next.id)
  return other && other.value !== next.value ? { control: other, value: next.value } : undefined
}

/** Rows for a plan: each control with its proposed value, each place with its hit. */
export function planRows(items, catalog) {
  const rows = []
  for (const item of items) {
    const control = catalog.controls.get(item.id)
    if (control) {
      const accepted = item.value === undefined ? undefined : acceptValue(control, item.value, catalog.models)
      const changes = accepted !== undefined && accepted.value !== control.value
      rows.push(changes ? { id: item.id, proposed: accepted.value } : { id: item.id })
      const implied = changes ? impliedChange({ control, value: accepted.value }, catalog) : undefined
      if (implied && !items.some(other => other.id === implied.control.id)) rows.push({ id: implied.control.id, proposed: implied.value })
    } else if (catalog.places.has(item.id)) rows.push({ id: item.id })
  }
  return rows
}

const plain = text => String(text ?? '').toLowerCase().trim()
const LATIN = /^[\x00-\x7f]+$/
// "Switch to dark" and "换成月光" name a value, not a setting: the choice that has it counts.
// Values that many settings share say nothing on their own.
const COMMON = new Set(['system', 'standard', 'normal', 'full', 'off', 'custom', 'stable'])
const names = (clause, word) => word.length >= 2 && (LATIN.test(word) ? new RegExp(`(?:^|[^a-z0-9])${word.replace(/[^a-z0-9 ]/g, '\\$&')}(?:$|[^a-z0-9])`).test(clause) : clause.includes(word))
const byValue = (clause, controls) => [...controls.values()]
  .filter(control => control.kind === 'choice' && control.options.some(([id, label]) => !COMMON.has(id) && (names(clause, plain(label)) || names(clause, plain(id)))))
  .map(control => control.id)

/**
 * What a half-typed sentence already names, found on this computer without a model.
 * Models and Bots the words name come as places, with the batch switch the search offers.
 */
export function previewRows(text, context, catalog, limit = PREVIEW_ROWS) {
  const rows = []
  const clauses = String(text ?? '').split(CLAUSE).map(part => part?.trim()).filter(Boolean)
  // Wishes set apart by spaces alone find nothing as one phrase.
  const phrases = clauses.flatMap(clause => (searchHits(clause, context).length > 0 ? [clause] : clause.split(/\s+/)))
  const found = phrases.map(phrase => [
    ...byValue(plain(phrase), catalog.controls).map(id => ({ id })),
    ...searchHits(phrase, context).map(hit => ({ id: placeId(hit), hit })),
  ])
  // One clause after another, best hit first, so every wish of a long sentence gets its row.
  for (let depth = 0; rows.length < limit && found.some(hits => depth < hits.length); depth += 1) {
    if (depth > 0 && found.length > 1) break
    for (const hits of found) {
      const entry = hits[depth]
      if (entry === undefined || rows.length >= limit || rows.some(row => row.id === entry.id)) continue
      if (catalog.controls.has(entry.id) || catalog.places.has(entry.id)) rows.push({ id: entry.id })
      else if (entry.hit !== undefined) rows.push({ id: entry.id, hit: entry.hit })
    }
  }
  return rows
}

/** The one setting or page these words are the exact name of. It needs no model to find. */
export function namedPlace(text, { homes, places }) {
  const name = plain(text)
  if (name === '') return undefined
  const hits = [...homes.values(), ...places.values()].filter(hit => plain(hit.title) === name || plain(hit.label) === name)
  return hits.find(hit => hit.isPage) ?? hits[0]
}

export const holdsSecret = text => detectSecrets(String(text ?? '')).length > 0

/**
 * Save changes, one request per batch. A refused batch leaves the others saved.
 * @param {{ control: any, value: unknown }[]} changes
 */
export async function saveChanges(changes) {
  const batches = new Map()
  for (const change of changes) {
    const { key, save } = change.control.batch
    if (!batches.has(key)) batches.set(key, { save, changes: [] })
    batches.get(key).changes.push(change)
  }
  const saved = []
  const failed = []
  for (const batch of batches.values()) {
    try {
      await batch.save(batch.changes.map(({ control, value }) => control.part(value)))
      saved.push(...batch.changes)
    } catch (error) {
      failed.push(...batch.changes.map(change => ({ ...change, message: error?.message ?? String(error) })))
    }
  }
  return { saved, failed }
}

/** A value in words, for the line that says what a setting is now. */
export function valueText(control, value, models = []) {
  if (value === null || value === undefined || value === '') {
    if (control.kind === 'model' && control.fallback) return models.find(model => model.ref === control.fallback)?.name ?? control.fallback
    return t('Default')
  }
  if (control.kind === 'switch') return value ? t('On') : t('Off')
  if (control.kind === 'choice') return control.options.find(([id]) => id === value)?.[1] ?? String(value)
  if (control.kind === 'number') return (control.format ?? String)(value)
  if (control.kind === 'model') return models.find(model => model.ref === value)?.name ?? value
  return String(value)
}
