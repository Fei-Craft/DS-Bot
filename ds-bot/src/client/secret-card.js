// Secret cards: a Bot's request_secret shows a card where the user types a key the
// Bot never sees, or lets the Bot use a key that is already saved. The settings page
// lists the saved keys and who may use them. Values only ever travel from these
// inputs to the host; nothing here reads one back.
import { createElement as h, useEffect, useId, useRef, useState } from 'react'
import { CheckIcon, LockIcon, PlusIcon, RefreshIcon, TrashIcon, WarnIcon } from './icons.js'
import { BotAvatar, BotMark } from './mark.js'
import { contentText, currentPart } from './text.js'
import { dateLocale, t } from './i18n.js'
import { SPRING_POP, SPRING_SHAPE, Segmented, reducedMotion, spring } from './motion.js'
import { useDockHold } from './card-hold.js'
import { requestOfCall } from '../shared/closed-cards.js'
import { heldCardKey } from './sources.js'
import { CellEmpty } from './cell-empty.js'
import { MiddleEllipsis, useStableBusyWidth } from './ui/controls.js'
import { DeepView } from './ui/deep-view.js'
import { DeepViewActions, DeepViewFields, MaskedInput, useCardAction } from './ui/deep-view-blocks.js'

export { MaskedInput }

const MIN_VALUE = 4
const MAX_OP_REF_LENGTH = 512
const NONE = {}
const OP_REF_RE = /^op:\/\/[A-Za-z0-9._:@+-]+\/[A-Za-z0-9._:@+-]+\/[A-Za-z0-9._:@+-]+(?:\/[A-Za-z0-9._:@+-]+)?$/
const validOpRef = value => {
  const trimmed = String(value ?? '').trim()
  if (trimmed.length === 0 || trimmed.length > MAX_OP_REF_LENGTH || !OP_REF_RE.test(trimmed)) return false
  return !trimmed.slice(5).split('/').some(seg => seg === '.' || seg === '..')
}

// What a host without roster.secretStore.providers still offers: the built-in
// 1Password source. Real metadata always comes from the host's provider list.
const BUILTIN_PROVIDERS = [{
  kind: 'onepassword',
  label: '1Password',
  referencePrefix: 'op://',
  referenceHint: 'op://vault/item/field',
  configFields: [{ key: 'account', label: 'Account', type: 'text', placeholder: 'my.1password.com' }],
  supportsUnlock: false,
  supportsLock: false,
  supportsStatus: false,
  supportsTransient: false,
  builtin: true,
  config: {},
}]

const providersOf = roster => (Array.isArray(roster?.secretStore?.providers) ? roster.secretStore.providers : BUILTIN_PROVIDERS)
const providerOf = (roster, kind) => providersOf(roster).find(provider => provider?.kind === kind)
const providerNameOf = provider => provider?.label || provider?.kind || ''

const hasControlChar = (value) => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 32 || code === 127) return true
  }
  return false
}

// op:// keeps its strict built-in syntax; any other provider gets the basic shape
// its own referencePrefix declares, and the host does the final validation.
const validProviderReference = (provider, value) => {
  const trimmed = String(value ?? '').trim()
  if (trimmed.length === 0 || !provider) return false
  if (provider.kind === 'onepassword' || provider.referencePrefix === 'op://') return validOpRef(trimmed)
  const prefix = typeof provider.referencePrefix === 'string' ? provider.referencePrefix : ''
  if (prefix === '') return !hasControlChar(trimmed)
  return trimmed.startsWith(prefix) && trimmed.length > prefix.length && !hasControlChar(trimmed)
}

const inLocalWindow = () => {
  const loc = typeof location !== 'undefined' && location !== null ? location
    : typeof window !== 'undefined' && window !== null ? window.location : undefined
  if (!loc) return true
  const protocol = String(loc.protocol ?? '')
  if (protocol !== 'http:' && protocol !== 'https:') return true
  const host = String(loc.hostname ?? '').toLowerCase()
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
}

export const KeyIcon = () => h('svg', { width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
  h('circle', { cx: 6.75, cy: 10, r: 3.25 }), h('path', { d: 'M10 10h7M14.25 10v2.5M16.75 10v1.8' }))

const insecure = () => typeof location !== 'undefined' && location.protocol === 'http:'
  && !/^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/.test(location.hostname)

const scopeLabel = (scope, roster) => {
  if (scope === 'all') return t('All Bots')
  const names = (scope ?? []).map(id => roster.byId[id]?.name).filter(Boolean)
  return names.length === 0 ? t('No Bot') : names.join(t(' and '))
}
const when = time => (Number.isFinite(time) ? new Date(time).toLocaleString(dateLocale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '')

function ScopeSwitch({ value, onChange, bot, className = 'bt-secret-scope-seg' }) {
  const options = [['all', t('All Bots')], ['bot', t('Only {name}', { name: bot.name })]]
  return h(Segmented, { label: t('Who may use it'), value, className },
    options.map(([id, text]) => h('button', {
      key: id, type: 'button', 'aria-pressed': value === id, title: text, onClick: () => onChange(id),
    }, text)))
}

function SourceSwitch({ value, onChange, providers = [], className = 'bt-secret-scope-seg' }) {
  const options = [['value', t('Direct value')], ...providers.filter(provider => provider?.kind).map(provider => [provider.kind, providerNameOf(provider)])]
  return h(Segmented, { label: t('Secret source'), value, className },
    options.map(([id, text]) => h('button', {
      key: id, type: 'button', 'aria-pressed': value === id, title: text, onClick: () => onChange(id),
    }, text)))
}

export function SecretCard({ sessionId, bot, request, roster, actions, inline = false }) {
  const secret = (roster.secrets ?? []).find(entry => entry.name === request.name)
  const providers = providersOf(roster)
  const secretProviderAvailable = secret?.kind === 'external' && providers.some(provider => provider?.kind === secret.providerId)
  const isReplace = request.kind === 'replace'
  const [value, setValue] = useState('')
  const [reference, setReference] = useState(() => (isReplace && secret?.kind === 'external' && typeof secret.reference === 'string' ? secret.reference : ''))
  const [source, setSource] = useState(() => (isReplace && secretProviderAvailable ? secret.providerId : 'value'))
  const [scope, setScope] = useState('all')
  const [replacing, setReplacing] = useState(false)
  const touchedRef = useRef(false)
  useEffect(() => {
    if (!isReplace || touchedRef.current || secret?.kind !== 'external') return
    if (secretProviderAvailable) setSource(secret.providerId)
    if (typeof secret.reference === 'string' && secret.reference !== '') setReference(secret.reference)
  }, [isReplace, secret?.kind, secret?.providerId, secret?.reference, secretProviderAvailable])
  const hold = useDockHold(sessionId, 'secret', request.id, actions, inline)
  const noteId = useId()
  const delivery = request.delivery ?? 'vault'
  const isVault = delivery === 'vault'
  const isRef = delivery === 'ref'
  const isFile = delivery === 'file'
  const shellFileMode = roster?.prefs?.secretShellMode === 'file'
  const activeProvider = source === 'value' ? null : providers.find(provider => provider?.kind === source) ?? null
  const effectiveSource = activeProvider ? activeProvider.kind : 'value'
  const sourceLabel = providerNameOf(activeProvider) || effectiveSource
  const secretUnavailable = secret?.kind === 'external' && (secret.providerAvailable === false || secret.externalStatus === 'unavailable')
  const { busy, error, run } = useCardAction(
    (make) => {
      hold()
      return make()
    },
    {
      formatError: raw => String(raw ?? ''),
      onSuccess: () => { setValue(''); setReference('') },
    },
  )
  const cancel = () => { void run(() => actions.secretCancel(request.id)) }
  const filling = request.kind === 'fill' || isReplace || replacing
  const usingExternal = isVault && filling && effectiveSource !== 'value'
  const long = value.trim().length >= MIN_VALUE
  const refReady = usingExternal && validProviderReference(activeProvider, reference)
  const ready = usingExternal ? refReady : long
  const save = () => {
    if (!ready || busy) return
    if (usingExternal) {
      void run(() => actions.secretSet(isReplace
        ? { requestId: request.id, reference: reference.trim(), providerId: activeProvider?.kind, expectedKind: 'replace' }
        : { requestId: request.id, reference: reference.trim(), providerId: activeProvider?.kind, scope }))
    } else if (isVault) {
      void run(() => actions.secretSet(isReplace
        ? { requestId: request.id, value, expectedKind: 'replace' }
        : { requestId: request.id, value, scope }))
    } else {
      void run(() => actions.secretSet({ requestId: request.id, value }))
    }
  }
  const allow = () => { if (!busy) void run(() => actions.secretAllow(request.id)) }
  const warn = insecure() ? h('div', { className: 'bt-secret-warn', role: 'note' }, h(WarnIcon), t('This page is not on HTTPS: the key crosses the network unencrypted.')) : null
  const fileWarn = isFile
    ? h('div', { className: 'bt-secret-warn', role: 'note' }, h(WarnIcon), t('This key will be saved in a temporary file only your user can read and deleted after 24 hours.'))
    : null
  const envVar = shellFileMode ? `$DSH_SECRET_FILE_${request.name}` : `$DSH_SECRET_${request.name}`
  const note = isRef
    ? [
        t('One-time reference: not saved to Settings → Secrets, deleted on first use, and expires in 24 hours.'),
        filling && value !== '' && !long ? t(' At least {count} characters.', { count: MIN_VALUE }) : '',
      ]
    : isFile
      ? [
          t('{bot} never sees the value here. It receives only the temporary file path.', { bot: bot.name }),
          filling && value !== '' && !long ? t(' At least {count} characters.', { count: MIN_VALUE }) : '',
        ]
      : usingExternal
        ? [
            t('{bot} never sees the value. Only a {prefix} reference is saved; {provider} resolves it on demand.', { bot: bot.name, prefix: activeProvider?.referencePrefix ?? '', provider: sourceLabel }),
            reference !== '' && !refReady ? (activeProvider?.referenceHint ? t(' Use {hint}.', { hint: activeProvider.referenceHint }) : '') : '',
          ]
        : [
            t("{bot} never sees the value. It reaches {bot}'s shell as ", { bot: bot.name }),
            h('code', null, envVar),
            '.',
            filling && value !== '' && !long ? t(' At least {count} characters.', { count: MIN_VALUE }) : '',
          ]
  const submitLabel = busy
    ? (isReplace ? t('Updating…') : t('Saving…'))
    : isReplace ? t('Update') : isRef ? t('Provide once') : isFile ? t('Save to file') : t('Save')
  const startReplace = () => {
    hold()
    if (secret?.kind === 'external' && providers.some(provider => provider?.kind === secret.providerId)) {
      setSource(secret.providerId)
      if (typeof secret.reference === 'string' && secret.reference !== '') {
        setReference(prev => (prev === '' ? secret.reference : prev))
      }
    } else {
      setSource('value')
    }
    setReplacing(true)
  }
  const submitStable = useStableBusyWidth(busy)
  const footStart = isVault && filling && request.kind === 'fill'
    ? h(ScopeSwitch, { value: scope, onChange: next => { hold(); setScope(next) }, bot, className: 'bt-secret-seg-compact bt-secret-scope-compact' })
    : request.kind === 'allow' && !replacing
      ? h('button', { type: 'button', className: 'bt-q-btn bt-secret-replace', disabled: busy, onClick: startReplace }, t('Replace value'))
      : null
  const footer = h(DeepViewActions, {
    className: 'bt-secret-foot',
    start: footStart,
    actions: [
      { key: 'cancel', label: t('Cancel'), variant: 'secondary', disabled: busy, onClick: cancel },
      filling
        ? {
            key: 'save',
            ref: submitStable.ref,
            style: submitStable.style,
            label: submitLabel,
            variant: 'primary',
            disabled: !ready || busy,
            busy,
            onClick: () => { submitStable.capture(); save() },
          }
        : {
            key: 'allow',
            ref: submitStable.ref,
            style: submitStable.style,
            label: busy ? t('Allowing…') : t('Allow'),
            variant: 'primary',
            disabled: busy,
            busy,
            onClick: () => { submitStable.capture(); allow() },
          },
    ],
  })
  const noteNode = h('div', { className: 'bt-secret-note', id: noteId },
    h('span', { className: 'bt-secret-note-ico', 'aria-hidden': true }, h(LockIcon)),
    h('span', { className: 'bt-secret-note-text' }, ...note))
  const fieldHeaderRight = isVault
    ? h(SourceSwitch, { value: effectiveSource, onChange: next => { touchedRef.current = true; hold(); setSource(next) }, providers, className: 'bt-secret-seg-compact' })
    : null
  const fields = filling
    ? [
        usingExternal
          ? {
              id: 'reference',
              kind: 'text',
              label: t('{provider} reference', { provider: sourceLabel }),
              ariaLabel: t('{provider} reference', { provider: sourceLabel }),
              placeholder: activeProvider?.referenceHint || activeProvider?.referencePrefix || '',
              controlClassName: 'bt-secret-ref-input',
              value: reference,
              autoFocus: replacing,
              headerRight: fieldHeaderRight,
              note: noteNode,
              onChange: next => { touchedRef.current = true; hold(); setReference(next) },
            }
          : {
              id: 'value',
              kind: 'multiline-secret',
              label: t('Value'),
              ariaLabel: isReplace ? t('New value of {name}', { name: request.name }) : t('Value of {name}', { name: request.name }),
              placeholder: isReplace ? t('New value of {name}', { name: request.name }) : t('Value of {name}', { name: request.name }),
              value,
              autoFocus: replacing,
              headerRight: fieldHeaderRight,
              note: noteNode,
              onChange: next => { touchedRef.current = true; hold(); setValue(next) },
            },
      ]
    : []
  return h(DeepView, {
    as: 'div',
    className: 'bt-secret',
    headClassName: 'bt-secret-head',
    ariaDescribedBy: noteId,
    dataAttrs: { 'data-kind': request.kind, 'data-delivery': delivery },
    onFocusCapture: hold,
    onPointerDownCapture: hold,
    icon: h('span', { className: 'bt-secret-who' }, h(BotMark, { bot, size: 28 }), h('span', { className: 'bt-secret-lock' }, h(LockIcon))),
    title: isReplace
      ? t('Update existing secret')
      : request.kind === 'allow'
        ? t('Let {bot} use {name}?', { bot: bot.name, name: request.name })
        : t('{name} needs a key', { name: bot.name }),
    detail: h('span', { className: 'bt-secret-meta' },
      h('code', { className: 'bt-secret-name' }, h(MiddleEllipsis, { text: request.name, kind: 'id' })),
      request.purpose ? h('span', { className: 'bt-secret-meta-purpose' }, request.purpose) : null),
    onDismiss: busy ? null : cancel,
    dismissLabel: t('Cancel the request'),
    dismissTitle: t('Cancel'),
    busy,
    error,
    footer,
  },
  request.kind === 'allow' || isReplace
    ? h('div', { className: 'bt-secret-saved' }, h(KeyIcon), isReplace
      ? t('Replaces saved key · {scope}', { scope: scopeLabel(secret?.scope, roster) })
      : t('Saved for {scope}', { scope: scopeLabel(secret?.scope, roster) }))
    : null,
  secretUnavailable ? h('div', { className: 'bt-secret-error', role: 'alert' }, t('This provider is unavailable. The saved reference is kept.')) : null,
  fileWarn,
  filling ? h(DeepViewFields, { className: 'bt-secret-body', fields, busy, onSubmit: save }) : noteNode,
  warn)
}

function SettledSecret({ bot, request, roster }) {
  const canceled = request.status === 'canceled'
  const delivery = request.delivery ?? 'vault'
  const text = canceled
    ? (request.kind === 'replace'
      ? t('{bot} asked to update {name}', { bot: bot.name, name: request.name })
      : t('{bot} asked for {name}', { bot: bot.name, name: request.name }))
    : request.status === 'allowed' ? t('Allowed {bot} to use {name}', { bot: bot.name, name: request.name })
      : delivery === 'ref' ? t('Provided {name} once', { name: request.name })
        : delivery === 'file' ? t('Saved {name} to temp file', { name: request.name })
          : request.kind === 'replace' ? t('Updated {name}', { name: request.name })
            : t('Saved {name}', { name: request.name })
  return h(DeepView, {
    settled: true,
    className: 'bt-secret bt-secret-done',
    ariaLabel: text,
    dataAttrs: { 'data-status': request.status },
    icon: h('span', { className: 'bt-secret-who' }, h(BotMark, { bot, size: 22 })),
    title: [text, canceled || delivery !== 'vault' ? null : h('span', { key: 'sc', className: 'bt-secret-scope-tag' }, ` · ${scopeLabel(request.scope, roster)}`)],
    badge: canceled
      ? h('span', { className: 'bt-q-badge' }, t('Canceled'))
      : h('span', { className: 'bt-q-check bt-secret-check', title: t('Done') }, h(CheckIcon)),
  })
}

function RequestView({ sessionId, bot, request, roster, actions }) {
  return request.status === 'pending'
    ? h(SecretCard, { key: JSON.stringify([sessionId, request.id, request.kind]), sessionId, bot, request, roster, actions, inline: true })
    : h(SettledSecret, { bot, request, roster })
}

// The card at its request_secret call; a key that was already there gets one line.
export function SecretToolCell({ sessionId, callId, modelCallId, callSeq, callTime, name, done, content, roster, actions, heldCards = NONE }) {
  const bot = roster.byId[sessionId]
  if (!bot) return h(CellEmpty)
  const request = requestOfCall(roster.secretRequests?.[bot.id], sessionId, { callId, modelCallId, callSeq, callTime })
  if (request?.roomId !== undefined) return h(CellEmpty)
  if (request?.status === 'pending' && heldCards[heldCardKey('secret', request.id)] > 0) return h(CellEmpty)
  if (request) return h('div', { className: 'bt-q-inline' }, h(RequestView, { sessionId, bot, request, roster, actions }))
  if (done && /already saved/.test(contentText(content))) {
    return h('div', { className: 'bt-event' }, h('span', { className: 'bt-secret-event' }, h(KeyIcon), t('{bot} is using {name}', { bot: bot.name, name: name ?? t('a saved key') })))
  }
  // A read-only window shows no card, so the refusal is said in one line, or the Bot
  // just trails off with nothing on screen.
  if (done && contentText(content).startsWith('No card can be shown now')) {
    return h('div', { className: 'bt-event' }, h('span', { className: 'bt-secret-event' }, h(KeyIcon), t('{bot} could not ask for a key: this window can only view the team', { bot: bot.name })))
  }
  return h(CellEmpty)
}

// A card whose call the transcript does not draw (an earlier part of the chat, a
// hidden turn, a call outside the loaded history) waits in the conversation tail.
// Once editing starts it keeps that component until completion or cancellation.
export function SecretTail({ ctx }) {
  const { sessionId, actions, use } = ctx
  const roster = use.roster(value => value)
  const shown = use.cards(state => state[sessionId]) ?? NONE
  const held = use.heldCards(state => state[sessionId]) ?? NONE
  const bot = roster.byId?.[sessionId]
  if (!bot || currentPart(bot) !== sessionId) return null
  const drawn = entry => shown[entry.id] > 0 && !(held[heldCardKey('secret', entry.id)] > 0)
  const waiting = (roster.secretRequests?.[bot.id] ?? []).filter(entry => entry.roomId === undefined && entry.status === 'pending' && !drawn(entry))
  if (waiting.length === 0) return null
  return waiting.map(request => h('div', { key: JSON.stringify([sessionId, request.id, request.kind]), className: 'bt-q-inline' },
    h(SecretCard, { sessionId, bot, request, roster, actions })))
}

// -------------------------------------------------------------------------
// Settings page

function ScopeEditor({ secret, roster, onSave, disabled = false }) {
  const [mode, setMode] = useState(secret.scope === 'all' ? 'all' : 'some')
  const [picked, setPicked] = useState(secret.scope === 'all' ? [] : secret.scope)
  const toggle = id => { if (!disabled) setPicked(list => (list.includes(id) ? list.filter(item => item !== id) : [...list, id])) }
  const same = mode === 'all' ? secret.scope === 'all' : secret.scope !== 'all' && [...picked].sort().join() === [...secret.scope].sort().join()
  return h('div', { className: 'bt-secret-edit-block' },
    h('div', { className: 'bt-secret-edit-label' }, t('Who may use it')),
    h('div', { className: 'bt-secret-radios', role: 'radiogroup', 'aria-label': t('Who may use {name}', { name: secret.name }) },
      [['all', t('All Bots')], ['some', t('Chosen Bots')]].map(([id, text]) => h('label', { key: id, className: 'bt-secret-radio' },
        h('input', { type: 'radio', name: `scope-${secret.name}`, checked: mode === id, disabled, onChange: () => { if (!disabled) setMode(id) } }), text))),
    mode === 'some' ? h('div', { className: 'bt-secret-bots' }, roster.bots.map(bot => h('button', {
      key: bot.id, type: 'button', className: 'bt-secret-bot', disabled, 'aria-pressed': picked.includes(bot.id), onClick: () => toggle(bot.id),
    }, h(BotAvatar, { bot, size: 20, badge: false, live: false }), bot.name, picked.includes(bot.id) ? h(CheckIcon) : null))) : null,
    h('div', { className: 'bt-secret-row-actions' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || same, onClick: () => { if (!disabled) onSave(mode === 'all' ? 'all' : picked) } }, t('Save access'))))
}

function PurposeEditor({ secret, onSave, disabled = false }) {
  const [purpose, setPurpose] = useState(secret.purpose ?? '')
  const same = purpose.trim() === (secret.purpose ?? '')
  return h('div', { className: 'bt-secret-edit-block' },
    h('div', { className: 'bt-secret-edit-label' }, t('What it is for')),
    h('div', { className: 'bt-secret-inline' },
      h('input', { className: 'bt-input', disabled, 'aria-label': t('What it is for'), placeholder: t('What it is for'), value: purpose, spellCheck: false, autoComplete: 'off', onChange: event => { if (!disabled) setPurpose(event.target.value) } }),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || same, onClick: () => { if (!disabled) onSave(purpose.trim()) } }, t('Save'))))
}

function ValueEditor({ secret, onSave, disabled = false }) {
  const [value, setValue] = useState('')
  const [replaced, setReplaced] = useState(false)
  const long = value.trim().length >= MIN_VALUE
  const save = () => {
    if (disabled || !long) return
    void Promise.resolve(onSave(value)).then(ok => { if (ok) { setValue(''); setReplaced(true) } })
  }
  const edit = next => { if (disabled) return; setValue(next); setReplaced(false) }
  return h('div', { className: 'bt-secret-edit-block' },
    h('div', { className: 'bt-secret-edit-label' }, t('Replace the value')),
    h('div', { className: 'bt-secret-inline bt-secret-inline-multi' },
      h('label', { className: 'bt-q-field bt-secret-field bt-secret-field-multi' }, h(MaskedInput, { value, onChange: edit, onEnter: save, label: t('New value of {name}', { name: secret.name }), multiline: true, disabled })),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || !long, onClick: save }, t('Replace'))),
    value !== '' && !long ? h('div', { className: 'bt-set-hint' }, t('At least {count} characters.', { count: MIN_VALUE }))
      : replaced ? h('div', { className: 'bt-set-hint bt-secret-ok', role: 'status' }, h(CheckIcon), t('Replaced. Bots get the new value from their next command.')) : null)
}

function ReferenceEditor({ secret, roster, onSave, disabled = false }) {
  const [reference, setReference] = useState(secret.reference ?? '')
  const [saved, setSaved] = useState(false)
  const provider = providerOf(roster, secret.providerId)
  const providerLabel = providerNameOf(provider) || secret.providerId || ''
  const referenceHint = provider?.referenceHint || provider?.referencePrefix || ''
  const trimmed = reference.trim()
  const ready = validProviderReference(provider, trimmed) && trimmed !== (secret.reference ?? '')
  const save = () => {
    if (disabled || !ready) return
    void Promise.resolve(onSave(trimmed)).then(ok => { if (ok) setSaved(true) })
  }
  return h('div', { className: 'bt-secret-edit-block' },
    h('div', { className: 'bt-secret-edit-label' }, t('{provider} reference', { provider: providerLabel })),
    h('div', { className: 'bt-secret-inline' },
      h('input', {
        className: 'bt-input bt-secret-ref-input',
        disabled,
        'aria-label': t('{provider} reference', { provider: providerLabel }),
        placeholder: referenceHint,
        value: reference,
        spellCheck: false,
        autoComplete: 'off',
        onChange: event => { if (!disabled) { setReference(event.target.value); setSaved(false) } },
      }),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || !ready, onClick: save }, t('Save'))),
    trimmed !== '' && !validProviderReference(provider, trimmed)
      ? (referenceHint ? h('div', { className: 'bt-set-hint' }, t('Use {hint}.', { hint: referenceHint })) : null)
      : secret.externalError ? h('div', { className: 'bt-secret-error', role: 'alert' }, secret.externalError)
        : saved ? h('div', { className: 'bt-set-hint bt-secret-ok', role: 'status' }, h(CheckIcon), t('Updated.')) : null)
}

function SecretRow({ secret, roster, actions, run, open, onToggle, readOnly = false }) {
  const [confirm, setConfirm] = useState(false)
  useEffect(() => { if (!open) setConfirm(false) }, [open])
  const asker = secret.requestedBy ? roster.byId[secret.requestedBy]?.name ?? t('a deleted Bot') : t('you')
  const allowed = secret.scope === 'all' ? [] : secret.scope.map(id => roster.byId[id]).filter(Boolean)
  const external = secret.kind === 'external'
  const provider = external ? providerOf(roster, secret.providerId) : null
  const unavailable = external && (secret.providerAvailable === false || secret.externalStatus === 'unavailable')
  const meta = [t('Asked by {name}', { name: asker }), t('added {time}', { time: when(secret.createdAt) }), secret.lastUsedAt ? t('last used {time}', { time: when(secret.lastUsedAt) }) : t('not used yet')].join(' · ')
  return h('div', { className: 'bt-secret-item', 'data-open': open ? '' : undefined },
    h('button', { type: 'button', className: 'bt-set-row bt-secret-summary', 'aria-expanded': open, onClick: onToggle },
      h('span', { className: 'bt-set-copy' },
        h('span', { className: 'bt-secret-title' },
          h(KeyIcon),
          h('code', { className: 'bt-secret-name' }, h(MiddleEllipsis, { text: secret.name, kind: 'id' })),
          external ? h('span', { className: 'bt-tag' }, providerNameOf(provider) || secret.providerId || '') : null,
          unavailable ? h('span', { className: 'bt-tag bt-secret-tag-warn' }, t('Unavailable')) : null,
          external && !unavailable && secret.externalStatus === 'error' ? h('span', { className: 'bt-tag bt-secret-tag-warn' }, t('Error')) : null,
          secret.purpose ? h('span', { className: 'bt-secret-purpose' }, secret.purpose) : null),
        h('span', { className: 'bt-set-hint' }, meta)),
      h('span', { className: 'bt-set-control' },
        secret.scope === 'all' ? h('span', { className: 'bt-tag' }, t('All Bots'))
          : allowed.length === 0 ? h('span', { className: 'bt-tag' }, t('No Bot'))
            : h('span', { className: 'bt-secret-faces', title: allowed.map(bot => bot.name).join(', ') }, allowed.slice(0, 5).map(bot => h(BotAvatar, { key: bot.id, bot, size: 20, badge: false, live: false }))))),
    open ? h('div', { className: 'bt-secret-edit' },
      unavailable ? h('div', { className: 'bt-secret-error', role: 'alert' }, t('This provider is unavailable. The saved reference is kept.')) : null,
      h(ScopeEditor, { key: JSON.stringify(secret.scope), secret, roster, disabled: readOnly, onSave: scope => run(actions.secretUpdate(secret.name, { scope })) }),
      h(PurposeEditor, { key: secret.purpose ?? '', secret, disabled: readOnly, onSave: purpose => run(actions.secretUpdate(secret.name, { purpose })) }),
      external
        ? h(ReferenceEditor, { key: secret.reference ?? '', secret, roster, disabled: readOnly, onSave: reference => run(actions.secretSet({ name: secret.name, reference, providerId: provider?.kind })) })
        : h(ValueEditor, { secret, disabled: readOnly, onSave: value => run(actions.secretSet({ name: secret.name, value })) }),
      h('div', { className: 'bt-secret-row-actions' },
        confirm
          ? [
              h('span', { key: 'q', className: 'bt-set-hint' }, t('Delete {name}? Bots lose it at once.', { name: secret.name })),
              h('button', { key: 'no', type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setConfirm(false) }, t('Keep')),
              h('button', { key: 'yes', type: 'button', className: 'bt-soft bt-soft-sm bt-secret-danger', disabled: readOnly, onClick: () => { if (!readOnly) void run(actions.secretDelete(secret.name)) } }, t('Delete')),
            ]
          : h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-secret-danger', disabled: readOnly, onClick: () => { if (!readOnly) setConfirm(true) } }, h(TrashIcon), t('Delete')))) : null)
}

function AddSecret({ roster, actions, run, onDone }) {
  const [name, setName] = useState('')
  const [purpose, setPurpose] = useState('')
  const [source, setSource] = useState('value')
  const [value, setValue] = useState('')
  const [reference, setReference] = useState('')
  const providers = providersOf(roster)
  const activeProvider = source === 'value' ? null : providers.find(provider => provider?.kind === source) ?? null
  const effectiveSource = activeProvider ? activeProvider.kind : 'value'
  const sourceLabel = providerNameOf(activeProvider) || effectiveSource
  const root = useRef(null)
  useEffect(() => { root.current?.scrollIntoView?.({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' }) }, [])
  const nameReady = /^[A-Za-z][\w-]{0,63}$/.test(name.trim())
  const ready = nameReady && (effectiveSource === 'value' ? value.trim().length >= MIN_VALUE : validProviderReference(activeProvider, reference))
  const save = () => {
    if (!ready) return
    const payload = effectiveSource === 'value'
      ? { name, purpose, value, scope: 'all' }
      : { name, purpose, reference: reference.trim(), providerId: activeProvider?.kind, scope: 'all' }
    void run(actions.secretSet(payload)).then(ok => { if (ok) { setValue(''); setReference(''); onDone() } })
  }
  return h('div', { ref: root, className: 'bt-set-row bt-set-paste bt-secret-add' },
    h(SourceSwitch, { value: effectiveSource, onChange: setSource, providers }),
    h('input', { className: 'bt-input', 'aria-label': t('Key name'), placeholder: t('NAME, e.g. GITHUB_TOKEN'), value: name, spellCheck: false, autoComplete: 'off', autoFocus: true, onChange: event => setName(event.target.value.toUpperCase()) }),
    h('input', { className: 'bt-input', 'aria-label': t('What it is for'), placeholder: t('What it is for'), value: purpose, autoComplete: 'off', onChange: event => setPurpose(event.target.value) }),
    effectiveSource !== 'value'
      ? h('input', {
          className: 'bt-input bt-secret-ref-input',
          'aria-label': t('{provider} reference', { provider: sourceLabel }),
          placeholder: activeProvider?.referenceHint || activeProvider?.referencePrefix || '',
          value: reference,
          spellCheck: false,
          autoComplete: 'off',
          onChange: event => setReference(event.target.value),
          onKeyDown: (event) => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return
            event.preventDefault()
            save()
          },
        })
      : h('label', { className: 'bt-q-field bt-secret-field bt-secret-field-multi' }, h(MaskedInput, { value, onChange: setValue, onEnter: save, label: t('Value'), multiline: true })),
    h('div', { className: 'bt-secret-row-actions' },
      h('span', { className: 'bt-set-hint' }, t('New keys are for all Bots; narrow it down afterwards.')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onDone }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: !ready, onClick: save }, t('Save key'))))
}

// The optional encryption card at the top of Settings → Secrets. Off is the default
// and keeps today's file; on rewrites the same secrets.json as a passphrase-locked
// envelope. A start without a passphrase shows the locked state here, with the way to
// unlock it and the environment source for unattended runs.
function SecretStoreCard({ store, actions, run, Section, readOnly = false }) {
  const mode = store?.mode ?? 'plaintext'
  const locked = store?.locked === true
  const [passphrase, setPassphrase] = useState('')
  const [confirm, setConfirm] = useState('')
  const [form, setForm] = useState(null)
  const [busy, setBusy] = useState(false)
  const reset = () => { setPassphrase(''); setConfirm(''); setForm(null) }
  const submit = action => {
    if (readOnly || busy || passphrase.length < 8) return
    setBusy(true)
    void run(action(passphrase)).then(ok => { if (ok) reset() }).finally(() => setBusy(false))
  }
  const field = (label, value, onChange, autoFocus) => h('label', { className: 'bt-q-field bt-secret-field' },
    h(MaskedInput, { value, onChange, label, autoFocus, disabled: readOnly }))
  const row = children => h('div', { className: 'bt-secret-row-actions' }, children)
  if (locked) {
    const reason = store?.reason
    const why = reason === 'passphrase-source'
      ? t('The passphrase file named by DS_BOT_SECRETS_PASSPHRASE_FILE could not be read.')
      : reason === 'wrong-passphrase'
        ? t('The passphrase in the environment or the passphrase file did not unlock the secrets.')
        : t('No passphrase was found at startup. Enter it here, or set DS_BOT_SECRETS_PASSPHRASE_FILE for unattended starts.')
    return h(Section, { title: t('Encryption at rest'), tour: 'secret-encrypt', settingId: 'secret-encrypt' },
      h('div', { className: 'bt-set-row bt-bs-stack' },
        h('span', { className: 'bt-set-copy' },
          h('span', { className: 'bt-bs-label' }, t('Secrets are locked')),
          h('span', { className: 'bt-set-hint' }, why)),
        field(t('Passphrase'), passphrase, setPassphrase, true),
        row(h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: readOnly || busy || passphrase.length < 8, onClick: () => submit(actions.secretUnlock) }, t('Unlock')))))
  }
  if (mode === 'encrypted') {
    const desc = t('Keys are stored encrypted. They stay decrypted in memory while DS Bot runs.')
    return h(Section, { title: t('Encryption at rest'), tour: 'secret-encrypt', settingId: 'secret-encrypt' },
      form === 'decrypt' && !readOnly
        ? [
            h('div', { key: 'hint', className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, desc)),
            h('div', { key: 'form', className: 'bt-set-row bt-bs-stack' },
              field(t('Passphrase'), passphrase, setPassphrase, true),
              row([
                h('button', { key: 'cancel', type: 'button', className: 'bt-soft bt-soft-sm', onClick: reset }, t('Cancel')),
                h('button', { key: 'off', type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly || busy || passphrase.length < 8, onClick: () => submit(actions.secretDecrypt) }, t('Turn off encryption')),
              ])),
          ]
        : h('div', { className: 'bt-set-row' },
          h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-set-hint' }, desc)),
          h('span', { className: 'bt-set-control' },
            h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly, onClick: () => { if (!readOnly) { setForm('decrypt'); setPassphrase('') } } }, t('Turn off encryption')))))
  }
  const desc = t('Keys are stored in a file only this user can read, but the values are not encrypted.')
  return h(Section, { title: t('Encryption at rest'), tour: 'secret-encrypt', settingId: 'secret-encrypt' },
    form === 'encrypt' && !readOnly
      ? [
          h('div', { key: 'hint', className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, desc)),
          h('div', { key: 'form', className: 'bt-set-row bt-bs-stack' },
            field(t('Passphrase (at least 8 characters)'), passphrase, setPassphrase, true),
            field(t('Repeat the passphrase'), confirm, setConfirm),
            confirm !== '' && confirm !== passphrase ? h('div', { className: 'bt-set-hint' }, t('The passphrases do not match.')) : null,
            row([
              h('button', { key: 'cancel', type: 'button', className: 'bt-soft bt-soft-sm', onClick: reset }, t('Cancel')),
              h('button', { key: 'on', type: 'button', className: 'bt-send bt-soft-sm', disabled: readOnly || busy || passphrase.length < 8 || passphrase !== confirm, onClick: () => submit(actions.secretEncrypt) }, t('Turn on encryption')),
            ])),
        ]
      : h('div', { className: 'bt-set-row' },
        h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-set-hint' }, desc)),
        h('span', { className: 'bt-set-control' },
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly, onClick: () => { if (!readOnly) setForm('encrypt') } }, t('Encrypt keys at rest')))))
}

function providerOptionValue(option) {
  return typeof option === 'string' ? option : String(option?.value ?? '')
}

function providerOptionLabel(option) {
  return typeof option === 'string' ? option : String(option?.label ?? option?.value ?? '')
}

function providerBaseline(fields, saved) {
  const out = {}
  for (const field of fields) {
    const value = saved[field.key]
    out[field.key] = value !== undefined && value !== '' ? value
      : field.default !== undefined && field.default !== '' ? field.default
        : field.type === 'enum' && field.required === true ? providerOptionValue(field.options?.[0]) : ''
  }
  return out
}

function providerStateMeta(state) {
  if (state === 'ready') return { tone: 'ready', text: t('Ready') }
  if (state === 'unlocked') return { tone: 'ready', text: t('Unlocked') }
  if (state === 'locked') return { tone: 'warn', text: t('Locked') }
  if (state === 'unavailable') return { tone: 'error', text: t('Unavailable') }
  if (state === 'error') return { tone: 'error', text: t('Error') }
  return { tone: 'neutral', text: state }
}

function ProviderFieldControl({ field, value, labelOf, readOnly, onChange, onEnter }) {
  if (field.type === 'enum') {
    const choices = (field.options ?? []).map(option => [providerOptionValue(option), labelOf(providerOptionLabel(option))])
    if (field.required !== true && !field.default) choices.unshift(['', t('Not set')])
    return h(Segmented, { label: labelOf(field.label), value: String(value ?? ''), className: 'bt-secret-seg-compact' },
      choices.map(([optionVal, label]) => h('button', {
        key: optionVal,
        type: 'button',
        'aria-pressed': String(value ?? '') === optionVal,
        disabled: readOnly,
        onClick: () => { if (!readOnly) onChange(optionVal) },
      }, label)))
  }
  return h('input', {
    className: 'bt-input bt-secret-provider-input',
    type: field.type === 'https-url' ? 'url' : 'text',
    disabled: readOnly,
    'aria-label': labelOf(field.label),
    placeholder: field.placeholder ? labelOf(field.placeholder) : '',
    value: String(value ?? ''),
    spellCheck: false,
    autoComplete: 'off',
    onChange: event => { if (!readOnly) onChange(event.target.value) },
    onKeyDown: (event) => {
      if (event.key !== 'Enter' || event.nativeEvent?.isComposing || event.keyCode === 229) return
      event.preventDefault()
      onEnter()
    },
  })
}

function ProviderItem({ provider, actions, run, readOnly = false }) {
  const fields = Array.isArray(provider.configFields) ? provider.configFields : []
  const saved = provider.config ?? {}
  const savedKey = JSON.stringify(saved)
  const baseline = providerBaseline(fields, saved)
  const [draft, setDraft] = useState(() => baseline)
  const [savedNotice, setSavedNotice] = useState(false)
  const [status, setStatus] = useState(null)
  const [secret, setSecret] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [failure, setFailure] = useState('')
  const checkStable = useStableBusyWidth(busy)
  const sessionRequest = useRef(0)

  useEffect(() => {
    setDraft(providerBaseline(fields, provider.config ?? {}))
    setStatus(null)
    setSecret('')
    setBusy(false)
    setMessage('')
    setFailure('')
    return () => { sessionRequest.current += 1 }
  }, [savedKey])

  const local = inLocalWindow()
  const canCheck = local && provider.supportsStatus === true && typeof actions.secretProviderStatus === 'function'
  const canUnlock = local && provider.supportsUnlock === true && typeof actions.secretProviderUnlock === 'function'
  const canLock = local && provider.supportsLock === true && typeof actions.secretProviderLock === 'function'
  const supportsSession = (provider.supportsStatus === true && typeof actions.secretProviderStatus === 'function')
    || (provider.supportsUnlock === true && typeof actions.secretProviderUnlock === 'function')
    || (provider.supportsLock === true && typeof actions.secretProviderLock === 'function')
  const hasSession = local && supportsSession
  const statusAllowsUnlock = status !== null
    && (status.canUnlock === true || (status.canUnlock !== false && status.state !== 'ready' && status.state !== 'unlocked' && status.state !== 'unavailable'))
  const showUnlock = canUnlock && (provider.supportsStatus !== true || statusAllowsUnlock)
  const stateName = status && typeof status.state === 'string' ? status.state : ''
  const stateMeta = stateName ? providerStateMeta(stateName) : null
  const labelOf = value => (provider.builtin === true ? t(value) : value)
  const prefix = typeof provider.referencePrefix === 'string' && provider.referencePrefix !== '' ? provider.referencePrefix : ''
  const name = providerNameOf(provider)

  const change = (key, value) => { setDraft(prev => ({ ...prev, [key]: value })); setSavedNotice(false) }
  const dirty = fields.some(field => String(draft[field.key] ?? '') !== String(baseline[field.key] ?? ''))
  const valid = fields.every(field => field.required !== true || String(draft[field.key] ?? '').trim() !== '')
  const canSave = !readOnly && !busy && typeof actions.setPrefs === 'function' && valid && dirty
  const save = () => {
    if (!canSave) return
    const config = {}
    for (const field of fields) config[field.key] = draft[field.key] ?? ''
    void run(actions.setPrefs({ secretProviders: { [provider.kind]: config } })).then(ok => { if (ok) setSavedNotice(true) })
  }

  const runSessionRequest = (request, successMessage = '') => {
    const generation = ++sessionRequest.current
    setBusy(true); setMessage(''); setFailure('')
    void Promise.resolve().then(request).then(view => {
      if (sessionRequest.current !== generation) return
      setStatus(view ?? null)
      setMessage(successMessage)
    }, error => {
      if (sessionRequest.current !== generation) return
      setFailure(String(error?.message ?? error))
    }).finally(() => {
      if (sessionRequest.current === generation) setBusy(false)
    })
  }
  const check = () => {
    if (busy || !canCheck) return
    checkStable.capture()
    runSessionRequest(() => actions.secretProviderStatus(provider.kind))
  }
  const unlock = () => {
    if (busy || secret === '' || !canUnlock) return
    const value = secret
    setSecret('')
    runSessionRequest(() => actions.secretProviderUnlock(provider.kind, value), t('Unlocked.'))
  }
  const lock = () => {
    if (busy || !canLock) return
    runSessionRequest(() => actions.secretProviderLock(provider.kind), t('Locked.'))
  }

  const titleNode = h('span', { className: 'bt-secret-provider-title' },
    h('span', { className: 'bt-bs-label' }, name),
    prefix ? h('code', { className: 'bt-secret-prefix' }, prefix) : null)

  // Compact single-row layout for single-field providers without session controls (e.g. built-in 1Password).
  if (!hasSession && fields.length === 1) {
    const field = fields[0]
    return h('div', { className: 'bt-set-row bt-secret-provider-inline', 'data-provider': provider.kind },
      h('span', { className: 'bt-set-copy' },
        titleNode,
        field.hint ? h('span', { className: 'bt-set-hint' }, labelOf(field.hint)) : null),
      h('span', { className: 'bt-set-control bt-secret-provider-inline-ctrl' },
        h(ProviderFieldControl, { field, value: draft[field.key], labelOf, readOnly, onChange: val => change(field.key, val), onEnter: save }),
        savedNotice ? h('span', { className: 'bt-secret-inline-ok', role: 'status' }, h(CheckIcon), t('Saved.')) : null,
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: !canSave, onClick: save }, t('Save'))))
  }

  // Zero-config, zero-session provider: one quiet native row. A session-capable
  // provider on a remote window must not be labelled Ready just because its
  // session controls are hidden here.
  if (!hasSession && fields.length === 0 && !supportsSession) {
    return h('div', { className: 'bt-set-row bt-secret-provider-inline', 'data-provider': provider.kind },
      h('span', { className: 'bt-set-copy' }, titleNode),
      h('span', { className: 'bt-set-control' },
        h('span', { className: 'bt-secret-state', 'data-tone': 'ready' },
          h('span', { className: 'bt-secret-state-dot', 'aria-hidden': true }),
          h('span', null, t('Ready')))))
  }

  const hasBody = showUnlock || message !== '' || failure !== '' || fields.length > 0
  return h('div', { className: 'bt-secret-provider', 'data-provider': provider.kind },
    h('div', { className: 'bt-set-row bt-secret-provider-head' },
      h('span', { className: 'bt-set-copy' }, titleNode),
      hasSession ? h('span', { className: 'bt-set-control bt-secret-provider-actions' },
        stateMeta ? h('span', { className: 'bt-secret-state', role: 'status', 'data-state': stateName, 'data-tone': stateMeta.tone },
          h('span', { className: 'bt-secret-state-dot', 'aria-hidden': true }),
          h('span', null, stateMeta.text)) : null,
        canCheck ? h('button', {
          type: 'button',
          ref: checkStable.ref,
          style: checkStable.style,
          className: 'bt-soft bt-soft-sm',
          disabled: busy,
          onClick: check,
        }, busy ? t('Checking…') : t('Check status')) : null,
        canLock ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: lock }, t('Lock')) : null) : null),
    hasBody ? h('div', { className: 'bt-secret-provider-body' },
      message ? h('div', { className: 'bt-secret-provider-feedback bt-secret-ok', role: 'status' }, h(CheckIcon), h('span', null, message)) : null,
      failure ? h('div', { className: 'bt-secret-provider-feedback bt-secret-error', role: 'alert' }, failure) : null,
      showUnlock ? h('div', { className: 'bt-set-row bt-secret-provider-subrow' },
        h('span', { className: 'bt-set-copy' },
          h('span', { className: 'bt-secret-field-name' }, t('Unlock key'))),
        h('span', { className: 'bt-set-control bt-secret-provider-unlock-ctrl' },
          h('label', { className: 'bt-q-field bt-secret-field bt-secret-unlock-field' },
            h(MaskedInput, { value: secret, onChange: setSecret, onEnter: unlock, label: t('Unlock key'), disabled: busy })),
          h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: busy || secret === '', onClick: unlock }, t('Unlock')))) : null,
      fields.map(field => h('div', { key: field.key, className: 'bt-set-row bt-secret-provider-subrow' },
        h('span', { className: 'bt-set-copy' },
          h('span', { className: 'bt-secret-field-name' }, labelOf(field.label)),
          field.hint ? h('span', { className: 'bt-set-hint' }, labelOf(field.hint)) : null),
        h('span', { className: 'bt-set-control bt-secret-provider-field-ctrl' },
          h(ProviderFieldControl, { field, value: draft[field.key], labelOf, readOnly, onChange: val => change(field.key, val), onEnter: save })))),
      fields.length > 0 ? h('div', { className: 'bt-secret-provider-foot' },
        savedNotice ? h('span', { className: 'bt-set-hint bt-secret-ok bt-secret-foot-ok', role: 'status' }, h(CheckIcon), t('Saved.')) : null,
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: !canSave, onClick: save }, t('Save'))) : null) : null)
}

function SecretOptionsCard({ prefs, hasExternal, providers = [], actions, run, Section, readOnly = false }) {
  const shellMode = prefs?.secretShellMode === 'file' ? 'file' : 'env'
  const [refreshed, setRefreshed] = useState(false)
  const setMode = (next) => {
    if (readOnly || next === shellMode || typeof actions.setPrefs !== 'function') return
    void run(actions.setPrefs({ secretShellMode: next }))
  }
  const refreshExternal = () => {
    if (readOnly || typeof actions.secretRefreshExternal !== 'function') return
    setRefreshed(false)
    void run(actions.secretRefreshExternal()).then(ok => { if (ok) setRefreshed(true) })
  }
  const refreshBtn = hasExternal
    ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', disabled: readOnly, onClick: refreshExternal }, h(RefreshIcon), t('Refresh external secrets'))
    : null
  return [
    h(Section, { key: 'shell', title: t('Shell exposure') },
      h('div', { className: 'bt-set-row' },
        h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Shell exposure'))),
        h('span', { className: 'bt-set-control' },
          h(Segmented, { label: t('Shell exposure'), value: shellMode, className: 'bt-secret-seg-compact' },
            [['env', t('Environment')], ['file', t('Temp file')]].map(([id, text]) => h('button', {
              key: id, type: 'button', 'aria-pressed': shellMode === id, disabled: readOnly, onClick: () => setMode(id),
            }, text)))))),
    providers.length > 0 || hasExternal || refreshed
      ? h(Section, { key: 'providers', title: t('External providers'), action: refreshBtn, tour: 'secret-providers', settingId: 'secret-providers' },
          refreshed ? h('div', { className: 'bt-set-row bt-secret-notice-row' },
            h('span', { className: 'bt-set-hint bt-secret-ok bt-secret-foot-ok', role: 'status' }, h(CheckIcon), t('External cache cleared.'))) : null,
          providers.map(provider => h(ProviderItem, { key: `provider-${provider.kind}`, provider, actions, run, readOnly })))
      : null,
  ]
}

export function SecretsPage({ roster, actions, run, Section, onDismissTour = null, onLocalSubview = null }) {
  const readOnly = Boolean(roster?.readOnly)
  const [open, setOpen] = useState(null)
  const [adding, setAdding] = useState(false)
  useEffect(() => {
    if (!onLocalSubview) return undefined
    onLocalSubview('secrets', adding)
    return () => onLocalSubview('secrets', false)
  }, [onLocalSubview, adding])
  const secrets = roster.secrets ?? []
  const hasExternal = secrets.some(secret => secret.kind === 'external')
  const addBtn = adding ? null : h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', 'data-tour': 'secret-add', disabled: readOnly, onClick: () => { if (!readOnly) { onDismissTour?.(); setAdding(true) } } }, h(PlusIcon), t('Add a key'))
  return [
    h(SecretStoreCard, { key: 'store', store: roster.secretStore, actions, run, Section, readOnly }),
    h(Section, { key: 'list', title: secrets.length ? t('Saved keys · {count}', { count: secrets.length }) : null, action: addBtn },
      secrets.map(secret => h(SecretRow, { key: secret.name, secret, roster, actions, run, readOnly, open: open === secret.name, onToggle: () => setOpen(open === secret.name ? null : secret.name) })),
      adding && !readOnly ? h(AddSecret, { roster, actions, run, onDone: () => setAdding(false) }) : null),
    h(SecretOptionsCard, { key: 'options', prefs: roster.prefs, hasExternal, providers: providersOf(roster), actions, run, Section, readOnly }),
  ]
}

export const SECRET_CSS = `
.bt-secret{gap:12px}
.bt-secret-head{align-items:center;gap:10px;padding-bottom:10px;border-bottom:1px solid var(--bt-q-rule)}
.bt-secret-head .bt-q-title{font-size:14px;line-height:20px;font-weight:600}
.bt-secret-head .bt-q-x{align-self:flex-start}
.bt-secret-meta{display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin-top:2px}
.bt-secret-meta-purpose{font-size:12px;line-height:16px;color:var(--bt-ink-2);overflow-wrap:anywhere}
.bt-secret-who{position:relative;flex:none;display:inline-flex}
.bt-secret-lock{position:absolute;right:-4px;bottom:-3px;width:16px;height:16px;border-radius:50%;corner-shape:round;background:var(--bt-card);color:var(--bt-ink-2);display:inline-flex;align-items:center;justify-content:center;border:1px solid var(--bt-line-2);box-shadow:0 0 0 2px var(--bt-card);box-sizing:border-box}
.bt-secret-lock svg{width:10px;height:10px}
.bt-secret-name{display:inline-flex;align-items:baseline;max-width:100%;min-width:0;font-family:var(--bt-mono);font-size:11px;line-height:16px;font-weight:500;padding:1px 6px;border-radius:6px;background:var(--bt-hover);color:var(--bt-ink);letter-spacing:.01em;box-sizing:border-box}
.bt-secret-body{display:flex;flex-direction:column;gap:10px}
.bt-secret-input-group{display:flex;flex-direction:column;gap:6px}
.bt-secret-field-bar{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px 10px}
.bt-secret-field-label{font-size:12px;line-height:16px;font-weight:500;color:var(--bt-ink-2)}
.bt-secret-field{align-items:center;min-height:36px}
.bt-secret-field-multi{padding:7px 11px;align-items:stretch}
.bt-secret .bt-secret-field,.bt-secret .bt-secret-ref-input{min-height:38px;padding:8px 12px;border:1px solid var(--bt-line-2);border-radius:8px;background:var(--bt-main);box-sizing:border-box;transition:border-color .12s ease,box-shadow .12s ease,background-color .12s ease}
.bt-secret .bt-secret-field:focus-within,.bt-secret .bt-secret-ref-input:focus{border-color:var(--bt-accent);background:var(--bt-card);box-shadow:0 0 0 2px var(--bt-accent-soft);outline:none}
.bt-secret-body>.bt-secret-field,.bt-secret-input-group>.bt-secret-field,.bt-secret-add>.bt-secret-field{flex:none}
.bt-secret-input{flex:1;width:100%;min-width:0;margin:0;padding:0;border:0;outline:none;background:transparent;color:var(--bt-ink);font-family:var(--bt-mono);font-size:14px;line-height:20px;letter-spacing:.04em}
.bt-secret-input-multi{display:block;min-height:20px;max-height:160px;resize:none;overflow-x:hidden;overflow-y:hidden;white-space:pre-wrap;overflow-wrap:anywhere}
.bt-secret-input[data-masked]{-webkit-text-security:disc}
.bt-secret-input[data-masked="blur"]{color:transparent;text-shadow:0 0 7px var(--bt-ink);caret-color:var(--bt-ink)}
.bt-secret-input::placeholder{color:var(--bt-ink-3);font-family:var(--bt-font);letter-spacing:0;-webkit-text-security:none;text-shadow:none}
.bt-secret-scope{position:relative;display:inline-grid;grid-template-columns:1fr 1fr;align-self:flex-start;padding:2px;border-radius:999px;background:var(--bt-hover)}
.bt-secret-scope-seg{align-self:flex-start;max-width:100%}
.bt-secret-scope-seg button{min-width:0;overflow:hidden;text-overflow:ellipsis}
.bt-secret-seg-compact{padding:2px;border-radius:8px;flex:0 1 auto;max-width:100%;min-width:0}
.bt-secret-seg-compact button{flex:0 1 auto;min-width:0;min-height:24px;line-height:24px;padding:0 10px;border-radius:6px;font-size:12px;font-weight:500;overflow:hidden;text-overflow:ellipsis}
.bt-secret-seg-compact>.bt-thumb{border-radius:6px}
.bt-secret-scope-compact button{max-width:160px}
.bt-secret-foot{flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px 12px;padding-top:10px;border-top:1px solid var(--bt-q-rule)}
.bt-secret-foot .bt-q-btn,.bt-secret-foot .bt-q-submit{height:32px;padding:0 14px;font-size:13px}
.bt-secret-foot .bt-q-submit{padding:0 16px}
.bt-secret-replace{background:transparent;color:var(--bt-ink-2);padding:0 10px}
.bt-secret-replace:hover:not(:disabled){background:var(--bt-hover);color:var(--bt-ink)}
.bt-secret-glide{position:absolute;top:2px;bottom:2px;left:2px;width:calc(50% - 2px);border-radius:999px;background:var(--bt-main);box-shadow:0 1px 3px rgba(0,0,0,.08),inset 0 0 0 .5px color-mix(in srgb,var(--bt-ink) 6%,transparent);transition:${spring(SPRING_SHAPE, 'transform')}}
.bt-secret-glide[data-at="1"]{transform:translateX(100%)}
.bt-secret-seg{position:relative;z-index:1;height:28px;padding:0 14px;border:0;border-radius:999px;background:none;color:var(--bt-ink-2);font:inherit;font-size:13px;white-space:nowrap;cursor:pointer;transition:color .16s ease}
.bt-secret-seg[aria-checked=true]{color:var(--bt-ink);font-weight:500}
.bt-secret-seg:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-secret-ok{display:flex;align-items:center;gap:4px;margin-top:6px;animation:bt-secret-in var(--bt-spring-tap)}
.bt-secret-ok svg{width:13px;height:13px;color:var(--bt-green)}
@keyframes bt-secret-in{from{opacity:0;transform:translateY(-2px)}}
.bt-secret-saved{display:flex;align-items:center;gap:8px;padding:8px 10px;border-radius:8px;background:var(--bt-hover);font-size:12px;line-height:16px;color:var(--bt-ink-2)}
.bt-secret-saved svg{flex:none;color:var(--bt-ink)}
.bt-secret-note{display:flex;align-items:flex-start;gap:6px;font-size:12px;line-height:17px;color:var(--bt-ink-3)}
.bt-secret-note-ico{flex:none;display:inline-flex;margin-top:2px;opacity:.75}
.bt-secret-note-ico svg{width:12px;height:12px}
.bt-secret-note-text{min-width:0;overflow-wrap:anywhere}
.bt-secret-note code{font-family:var(--bt-mono);font-size:11px;padding:0 4px;border-radius:4px;background:var(--bt-hover);color:var(--bt-ink-2)}
.bt-secret-warn{display:flex;align-items:center;gap:6px;padding:6px 10px;border-radius:8px;font-size:12px;line-height:16px;color:var(--bt-warn);background:color-mix(in srgb,var(--bt-warn) 14%,transparent)}
.bt-secret-warn svg{flex:none}
.bt-secret-error{font-size:12px;line-height:16px;color:var(--bt-danger)}
.bt-secret .bt-q-btn:disabled{opacity:.5;cursor:default}
.bt-secret-done .bt-q-head{align-items:center}
.bt-secret-done .bt-q-title{font-size:13px;line-height:18px;color:var(--bt-ink-2);font-weight:500}
.bt-secret-scope-tag{font-weight:400;color:var(--bt-ink-3)}
.bt-secret-check{color:var(--bt-green);animation:bt-secret-pop ${SPRING_POP.duration}ms ${SPRING_POP.easing} backwards}
.bt-secret-done{animation:bt-secret-settle var(--bt-spring-shape) backwards}
@keyframes bt-secret-pop{from{opacity:0;transform:scale(.4)}}
@keyframes bt-secret-settle{from{opacity:.4;transform:scale(.985)}}
.bt-secret-event{display:inline-flex;align-items:center;gap:5px}
.bt-secret-title{display:flex;align-items:center;gap:6px;min-width:0;color:var(--bt-ink)}
.bt-secret-title svg{flex:none;color:var(--bt-ink-2)}
.bt-secret-purpose{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--bt-ink-2)}
.bt-secret-faces{display:inline-flex}
.bt-secret-faces>*+*{margin-left:-6px}
.bt-secret-edit{display:flex;flex-direction:column;gap:14px;padding:14px 16px 16px;border-top:.5px solid var(--bt-line);background:color-mix(in srgb,var(--bt-hover) 45%,transparent);animation:bt-q-in ${SPRING_SHAPE.duration}ms ${SPRING_SHAPE.easing} backwards,bt-veil-in .2s ease-out backwards}
.bt-secret-edit-block{display:flex;flex-direction:column;gap:8px}
.bt-secret-edit-label{font-size:12px;line-height:16px;font-weight:600;color:var(--bt-ink-2)}
.bt-secret-radios{display:flex;gap:16px;font-size:13px}
.bt-secret-radio{display:inline-flex;align-items:center;gap:6px;cursor:pointer}
.bt-secret-bots{display:flex;flex-wrap:wrap;gap:6px}
.bt-secret-bot{display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 10px 0 5px;border-radius:999px;border:.5px solid var(--bt-line);background:var(--bt-card);color:var(--bt-ink-2);font:inherit;font-size:12px;cursor:pointer;transition:background-color .12s ease,color .12s ease,border-color .12s ease}
.bt-secret-bot[aria-pressed=true]{background:var(--bt-active);color:var(--bt-ink);border-color:var(--bt-line-2)}
.bt-secret-bot svg{width:13px;height:13px}
.bt-secret-inline{display:flex;gap:8px;align-items:center}
.bt-secret-inline-multi{align-items:flex-end}
.bt-secret-inline-multi>.bt-soft-sm{margin-bottom:4px}
.bt-secret-inline .bt-input{flex:1;height:34px}
.bt-secret-row-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap}
.bt-secret-row-actions .bt-set-hint{flex:1}
.bt-secret-danger{color:var(--bt-danger);display:inline-flex;align-items:center;gap:4px}
.bt-secret-danger svg{width:13px;height:13px}
.bt-secret-add .bt-input{height:34px}
.bt-secret-ref-input{font-family:var(--bt-mono);font-size:13px}
.bt-secret-provider{display:flex;flex-direction:column}
.bt-secret-provider-title{display:inline-flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap}
.bt-secret-prefix{flex:none;font-family:var(--bt-mono);font-size:11px;line-height:16px;font-weight:500;padding:1px 6px;border-radius:4px;background:var(--bt-tag-bg);color:var(--bt-tag-ink)}
.bt-secret-provider-inline-ctrl{flex:0 1 65%;min-width:0;justify-content:flex-end;flex-wrap:wrap}
.bt-secret-provider-input{width:min(240px,100%);height:32px;font-size:13px;background:var(--bt-main)}
.bt-secret-provider-field-ctrl{flex:0 1 65%;min-width:0;justify-content:flex-end}
.bt-secret-provider-field-ctrl .bt-secret-provider-input{width:min(300px,100%)}
.bt-secret-provider-actions{flex-wrap:wrap;justify-content:flex-end;gap:6px}
.bt-secret-provider-body{display:flex;flex-direction:column;border-top:.5px solid var(--bt-line);background:color-mix(in srgb,var(--bt-hover) 32%,transparent)}
.bt-secret-provider-subrow{min-height:42px;padding:9px 16px 9px 24px}
.bt-secret-provider-body>.bt-secret-provider-subrow+.bt-secret-provider-subrow{border-top:.5px solid var(--bt-line)}
.bt-secret-field-name{font-size:13px;line-height:18px;color:var(--bt-ink-2)}
.bt-secret-provider-unlock-ctrl{flex:0 1 65%;min-width:0;justify-content:flex-end}
.bt-secret-unlock-field{display:flex;align-items:center;flex:0 1 226px;width:min(226px,100%);min-height:32px;height:32px;padding:0 11px;border:.5px solid var(--bt-line-2);border-radius:8px;background:var(--bt-main);box-sizing:border-box;transition:border-color .14s ease}
.bt-secret-unlock-field:focus-within{border-color:var(--bt-accent)}
.bt-secret-unlock-field .bt-secret-input{font-size:13px;line-height:18px}
.bt-secret-provider-feedback{display:flex;align-items:center;gap:6px;padding:10px 16px 2px 24px;margin-top:0;font-size:12px;line-height:16px}
.bt-secret-provider-foot{display:flex;align-items:center;justify-content:flex-end;gap:10px;padding:6px 16px 12px 24px}
.bt-secret-foot-ok{margin-top:0}
.bt-secret-inline-ok{display:inline-flex;align-items:center;gap:4px;font-size:12px;line-height:16px;color:var(--bt-ink-2);white-space:nowrap}
.bt-secret-inline-ok svg{width:13px;height:13px;color:var(--bt-green)}
.bt-secret-notice-row{min-height:38px;padding:8px 16px}
.bt-secret-state{display:inline-flex;align-items:center;gap:6px;font-size:12px;line-height:16px;color:var(--bt-ink-2);white-space:nowrap;padding:0 4px}
.bt-secret-state[data-tone=warn]{color:var(--bt-warn)}
.bt-secret-state[data-tone=error]{color:var(--bt-danger)}
.bt-secret-state-dot{flex:none;width:6px;height:6px;border-radius:50%;corner-shape:round;background:var(--bt-ink-3)}
.bt-secret-state[data-tone=ready] .bt-secret-state-dot{background:var(--bt-green)}
.bt-secret-state[data-tone=warn] .bt-secret-state-dot{background:var(--bt-warn)}
.bt-secret-state[data-tone=error] .bt-secret-state-dot{background:var(--bt-danger)}
.bt-secret-tag-warn{color:var(--bt-warn);background:color-mix(in srgb,var(--bt-warn) 14%,transparent)}
@container (max-width:520px){.bt-secret-provider-inline,.bt-secret-provider-subrow{flex-direction:column;align-items:stretch;gap:8px}.bt-secret-provider-inline-ctrl,.bt-secret-provider-field-ctrl,.bt-secret-provider-unlock-ctrl{flex:none;width:100%;max-width:100%;justify-content:flex-start}.bt-secret-provider-input,.bt-secret-provider-field-ctrl .bt-secret-provider-input,.bt-secret-unlock-field{flex:1 1 160px;width:100%;max-width:100%}}
@media (max-width:640px){.bt-secret .bt-secret-seg-compact button{min-height:34px;line-height:34px}.bt-secret-foot .bt-q-btn,.bt-secret-foot .bt-q-submit{min-height:36px;height:auto}}
@media (prefers-reduced-motion:reduce){.bt-secret-glide{transition:none}.bt-secret-check,.bt-secret-done,.bt-secret-ok,.bt-secret-edit{animation:none}}
`
