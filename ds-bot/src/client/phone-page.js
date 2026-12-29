import { createElement as h, useEffect, useMemo, useRef, useState } from 'react'
import qrcode from 'qrcode-generator'
import {
  SelectMenu,
  SettingRow,
  SettingSection,
  StatusAlert,
  Switch,
  SwitchRow,
  useStableBusyWidth,
} from './ui/controls.js'
import { MaskedInput } from './ui/deep-view-blocks.js'
import { Dialog } from './ui/dialog.js'
import { Collapse, PopoverMenu, useAnchoredMenu } from './ui/popover.js'
import { useLinger } from './motion.js'
import { ChevronDownIcon, ChevronUpIcon, PlusIcon } from './icons.js'
import { dateLocale, hostText, t } from './i18n.js'
import { browserPairingUrl } from './phone-browser.js'

const OFFICIAL_RELAY = 'wss://relay.dsbot.app/v1/link'
const DEFAULT_TS = { useServe: true, servePort: 8443, localPort: 0, publicUrl: '' }
const DEFAULT_SSH = {
  managed: false,
  target: '',
  sshPort: 22,
  identityFile: '',
  remoteBind: '127.0.0.1',
  remotePort: 8787,
  localPort: 8789,
  publicUrl: '',
  commands: {
    localForward: 'ssh -N -L 8789:127.0.0.1:8789 this-computer',
    reverseForward: 'ssh -N -R 127.0.0.1:8787:127.0.0.1:8789 user@your-server',
  },
}
const OFF = {
  mode: 'official',
  server: OFFICIAL_RELAY,
  customServer: '',
  on: false,
  status: 'off',
  webSupported: true,
  tailscale: DEFAULT_TS,
  ssh: DEFAULT_SSH,
  channels: [],
  availableProviders: [],
  phones: [],
  pairing: null,
}
// The quiet zone around a QR code is part of the code: scanners need it to find the edges.
const QUIET = 4
// The phone app ships with each DS Bot release, as the release's Android APK.
const APP_DOWNLOAD = 'https://github.com/Fei-Craft/DS-Bot/releases/latest'

const CAPACITY_ERROR_COPY = {
  RATE_LIMITED: 'The relay server is busy right now due to high traffic. Please try again later.',
  SERVER_FULL: 'The relay server is currently at capacity. Please try again later.',
  HOST_BUSY: 'The computer has too many remote connections right now. Please try again shortly.',
  SLOW_CONSUMER: 'The relay connection was interrupted by heavy traffic. Please try again shortly.',
}

// Known English strings emitted by built-in HostChannelProviders so they localize cleanly
// across all supported locales while leaving third-party plugin labels untouched.
const BUILTIN_COPY = {
  'Local network (LAN)': () => t('Local network (LAN)'),
  Tailscale: () => t('Tailscale'),
  'SSH tunnel': () => t('SSH tunnel'),
  'Custom relay': () => t('Custom relay'),
  'Official relay': () => t('Official relay'),
  'Address mode': () => t('Address mode'),
  'Automatic (private LAN IP)': () => t('Automatic (private LAN IP)'),
  'Manual private IP': () => t('Manual private IP'),
  'Private IP address': () => t('Private IP address'),
  Port: () => t('Port'),
  'Tailscale HTTPS (Serve)': () => t('Tailscale HTTPS (Serve)'),
  'HTTPS port': () => t('HTTPS port'),
  'Local port': () => t('Local port'),
  'Public address override': () => t('Public address override'),
  'Managed reverse tunnel': () => t('Managed reverse tunnel'),
  'SSH target': () => t('SSH target'),
  'SSH port': () => t('SSH port'),
  'Identity file': () => t('Identity file'),
  'Remote bind': () => t('Remote bind'),
  'Loopback (127.0.0.1)': () => t('Loopback (127.0.0.1)'),
  'All interfaces (0.0.0.0)': () => t('All interfaces (0.0.0.0)'),
  'Remote port': () => t('Remote port'),
  'Public address': () => t('Public address'),
  'Relay Server URL': () => t('Relay Server URL'),
  'RFC1918 IPv4 or IPv6 ULA address; never 0.0.0.0 or ::': () => t('RFC1918 IPv4 or IPv6 ULA address; never 0.0.0.0 or ::'),
  '0 chooses an automatic free loopback port for Tailscale Serve': () => t('0 chooses an automatic free loopback port for Tailscale Serve'),
}

function translateKnown(text) {
  if (typeof text !== 'string' || text === '') return ''
  return Object.hasOwn(BUILTIN_COPY, text) ? BUILTIN_COPY[text]() : text
}

function scopeLabel(scope) {
  if (scope === 'lan') return t('LAN')
  if (scope === 'vpn') return t('VPN')
  if (scope === 'loopback') return t('Loopback')
  if (scope === 'wan') return t('WAN')
  if (scope === 'local-radio') return t('Local radio')
  return ''
}

function channelStatusMeta(status) {
  switch (status) {
    case 'online': return { label: t('Online'), tone: 'ok' }
    case 'connecting': return { label: t('Connecting'), tone: undefined }
    case 'offline': return { label: t('Offline'), tone: 'warn' }
    case 'vault-locked': return { label: t('Vault locked'), tone: 'warn' }
    case 'unavailable': return { label: t('Plugin unavailable'), tone: 'error' }
    case 'error': return { label: t('Error'), tone: 'error' }
    default: return { label: t('Off'), tone: undefined }
  }
}

function phoneErrorText(source) {
  const raw = typeof source?.error === 'string' ? source.error : ''
  const code = typeof source?.errorCode === 'string' && source.errorCode !== ''
    ? source.errorCode
    : raw.trim()
  if (Object.hasOwn(CAPACITY_ERROR_COPY, code)) return t(CAPACITY_ERROR_COPY[code])
  return hostText(raw)
}

function globalStatusText(phone) {
  if (phone.error) return phoneErrorText(phone)
  if (!phone.on) return null
  if (phone.status === 'online') {
    return (phone.phones ?? []).some(entry => entry.connected) ? t('Phone online') : t('Ready')
  }
  if (phone.status === 'offline') return t('Offline')
  return t('Connecting…')
}

function serverHost(value) {
  const raw = String(value ?? '').trim()
  if (raw === '') return t('Not configured')
  try { return new URL(raw).host || raw } catch { return raw }
}

function QrCode({ text }) {
  const qr = qrcode(0, 'M')
  qr.addData(text)
  qr.make()
  const count = qr.getModuleCount()
  const size = count + QUIET * 2
  let path = ''
  for (let y = 0; y < count; y += 1) {
    for (let x = 0; x < count; x += 1) if (qr.isDark(y, x)) path += `M${x + QUIET} ${y + QUIET}h1v1h-1z`
  }
  return h('svg', { className: 'bt-phone-qr', viewBox: `0 0 ${size} ${size}`, role: 'img', 'aria-label': t('Pairing QR code'), shapeRendering: 'crispEdges' },
    h('rect', { width: size, height: size }),
    h('path', { d: path }))
}

function minutesLeft(until) {
  return Math.max(0, Math.ceil((until - Date.now()) / 60_000))
}

function tailscaleHint(probe, probing) {
  if (probing) return t('Checking…')
  const info = probe?.tailscale
  if (!info) return t('Not checked')
  if (!info.running) {
    if (info.installed === false || info.backendState === 'NotInstalled') return t('Tailscale is not installed')
    if (info.backendState === 'NeedsLogin') return t('Tailscale is installed but not signed in')
    if (info.backendState === 'Stopped' && (!info.error || info.error === 'Tailscale is not running' || info.error === 'Tailscale is Stopped')) {
      return t('Tailscale is not running')
    }
    return info.error ? hostText(info.error) : t('Tailscale is not running')
  }
  const parts = []
  if (info.nodeName) parts.push(info.nodeName)
  if (info.ip) parts.push(info.ip)
  if (info.dnsName) parts.push(info.dnsName)
  return parts.join(' · ') || t('Connected')
}

function isSecretField(field) {
  return field?.secret === true || field?.type === 'secret'
}

function buildInitialDraft(provider, config = {}) {
  const out = {}
  for (const field of provider?.fields ?? []) {
    if (isSecretField(field)) continue
    const raw = config && Object.hasOwn(config, field.key) ? config[field.key] : field.default
    if (field.type === 'boolean') out[field.key] = Boolean(raw)
    else if (field.type === 'number') out[field.key] = raw === undefined || raw === null ? '' : String(raw)
    else out[field.key] = raw === undefined || raw === null ? '' : String(raw)
  }
  return out
}

function serializeDraftConfig(provider, draft) {
  const out = {}
  for (const field of visibleFieldsFor(provider, draft)) {
    if (isSecretField(field)) continue
    const raw = draft[field.key]
    if (field.type === 'boolean') {
      out[field.key] = Boolean(raw)
    } else if (field.type === 'number') {
      const text = String(raw ?? '').trim()
      if (text === '') {
        if (field.default !== undefined) out[field.key] = field.default
      } else {
        const num = Number(text)
        out[field.key] = Number.isFinite(num) ? num : text
      }
    } else {
      out[field.key] = String(raw ?? '').trim()
    }
  }
  return out
}

function isDraftDirty(provider, savedConfig, draft, secretDrafts) {
  const visible = visibleFieldsFor(provider, draft)
  const visibleSecretKeys = new Set(visible.filter(isSecretField).map(f => f.key))
  for (const [k, v] of Object.entries(secretDrafts)) {
    if (visibleSecretKeys.has(k) && typeof v === 'string' && v.trim() !== '') return true
  }
  const base = buildInitialDraft(provider, savedConfig)
  for (const field of visible) {
    if (isSecretField(field)) continue
    const cur = draft[field.key]
    const prev = base[field.key]
    if (field.type === 'boolean') {
      if (Boolean(cur) !== Boolean(prev)) return true
    } else if (String(cur ?? '').trim() !== String(prev ?? '').trim()) {
      return true
    }
  }
  return false
}

function draftMissingRequired(provider, draft, secretDrafts) {
  for (const field of visibleFieldsFor(provider, draft)) {
    if (field.required !== true || field.type === 'boolean') continue
    const raw = isSecretField(field) ? secretDrafts[field.key] : draft[field.key]
    if (String(raw ?? '').trim() === '') return true
  }
  return false
}

function providerNeedsSetup(provider) {
  return (provider?.fields ?? []).some(field => (
    field.required === true
    && (isSecretField(field) || field.default === undefined || field.default === '')
  ))
}

function visibleFieldsFor(provider, draft) {
  const fields = provider?.fields ?? []
  if (provider?.type === 'builtin:direct-lan') {
    return fields.filter(f => f.key !== 'bindIp' || draft.bindMode === 'manual')
  }
  if (provider?.type === 'builtin:tailscale') {
    return fields.filter(f => f.key !== 'servePort' || draft.useServe !== false)
  }
  if (provider?.type === 'builtin:ssh') {
    const managedOnly = new Set(['target', 'sshPort', 'identityFile', 'remoteBind', 'remotePort'])
    return fields.filter(f => !managedOnly.has(f.key) || draft.managed === true)
  }
  return fields
}

function channelDisplayName(channel, provider) {
  const raw = channel?.label || provider?.name || channel?.id || ''
  return translateKnown(raw)
}

function fallbackScopeForType(type) {
  if (type === 'builtin:direct-lan') return 'lan'
  if (type === 'builtin:tailscale') return 'vpn'
  if (type === 'builtin:ssh') return 'loopback'
  return 'wan'
}

function testResultText(res) {
  if (!res) return ''
  if (res.ok) {
    if (typeof res.latencyMs === 'number' && Number.isFinite(res.latencyMs)) {
      return t('Reachable ({ms} ms)', { ms: res.latencyMs })
    }
    return res.message ? hostText(res.message) : t('Reachable')
  }
  return res.error
    ? hostText(res.error)
    : (res.message ? hostText(res.message) : t('Could not reach the Server'))
}

function ChannelFieldList({
  provider,
  channel = null,
  draft,
  secretDrafts,
  disabled,
  showAdvanced,
  onToggleAdvanced,
  onFieldChange,
  onSecretChange,
  onSubmit,
  tsNoHttps = false,
  Row,
}) {
  const fields = visibleFieldsFor(provider, draft)
  if (fields.length === 0) return null

  const primaryFields = fields.filter(f => f.advanced !== true)
  const advancedFields = fields.filter(f => f.advanced === true)
  const splitAdvanced = primaryFields.length > 0 && advancedFields.length > 0
  const topFields = splitAdvanced ? primaryFields : fields

  const renderField = (field) => {
    const label = translateKnown(field.label || field.key)
    const baseHint = field.hint ? translateKnown(field.hint) : null

    if (field.type === 'boolean') {
      let hint = baseHint
      let className = ''
      if (provider?.type === 'builtin:tailscale' && field.key === 'useServe') {
        if (tsNoHttps) {
          hint = t('HTTPS Certificates not enabled in Tailscale DNS')
          className = 'bt-phone-warn'
        } else {
          hint = draft[field.key] ? 'tailscale serve' : t('Direct IP')
        }
      } else if (provider?.type === 'builtin:ssh' && field.key === 'managed') {
        hint = draft[field.key] ? 'ssh -N -R' : '127.0.0.1'
      }
      return h(SwitchRow, {
        key: field.key,
        label,
        hint,
        className,
        on: Boolean(draft[field.key]),
        disabled,
        onChange: next => onFieldChange(field.key, next),
      })
    }

    if (field.type === 'select') {
      const options = (field.options ?? []).map(([val, optLabel]) => ({
        value: val,
        label: translateKnown(optLabel),
      }))
      const warnBind = provider?.type === 'builtin:ssh' && field.key === 'remoteBind' && draft[field.key] === '0.0.0.0'
      return h(Row, {
        key: field.key,
        label,
        hint: warnBind ? t('Exposes port on all interfaces; use a wss:// proxy') : baseHint,
        className: warnBind ? 'bt-phone-warn' : '',
      },
      h(SelectMenu, {
        'aria-label': label,
        value: String(draft[field.key] ?? field.default ?? ''),
        options,
        disabled,
        onChange: next => onFieldChange(field.key, next),
      }))
    }

    if (isSecretField(field)) {
      const secretState = channel?.secretStatus?.[field.key]
      const locked = secretState === 'vault-locked'
      const saved = secretState === 'set'
      const placeholder = locked
        ? t('Secrets vault is locked')
        : saved
          ? t('Saved — enter a new value to replace')
          : (field.placeholder || t('Enter value'))
      const hint = saved
        ? t('Saved in Secrets vault')
        : locked
          ? t('Unlock Secrets vault to edit')
          : baseHint
      return h(Row, {
        key: field.key,
        label,
        hint,
        stack: true,
        className: locked ? 'bt-phone-warn' : '',
      },
      h('label', { className: 'bt-q-field bt-secret-field bt-phone-secret' },
        h(MaskedInput, {
          value: secretDrafts[field.key] ?? '',
          onChange: next => onSecretChange(field.key, next),
          onEnter: onSubmit,
          label,
          placeholder,
          disabled: disabled || locked,
        })))
    }

    const inputType = field.type === 'number' ? 'number' : (field.type === 'url' ? 'url' : 'text')
    const placeholder = field.placeholder ?? (field.default !== undefined && field.default !== '' ? String(field.default) : '')
    return h(Row, { key: field.key, label, hint: baseHint },
      h('input', {
        type: inputType,
        className: 'bt-input bt-la-code-input bt-phone-field-input',
        value: draft[field.key] ?? '',
        placeholder,
        spellCheck: false,
        autoComplete: 'off',
        disabled,
        'aria-label': label,
        onChange: event => onFieldChange(field.key, event.target.value),
        onKeyDown: (event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            onSubmit?.()
          }
        },
      }))
  }

  return [
    ...topFields.map(renderField),
    splitAdvanced ? h('button', {
      key: 'adv-toggle',
      type: 'button',
      className: 'bt-set-row bt-set-collapse',
      'aria-expanded': showAdvanced,
      onClick: onToggleAdvanced,
    },
    h('span', { className: 'bt-set-copy' },
      h('span', { className: 'bt-set-collapse-title' }, t('Advanced'))),
    h('span', { className: 'bt-chevron bt-collapse-chevron', 'data-open': showAdvanced || undefined }, h(ChevronDownIcon))) : null,
    splitAdvanced ? h(Collapse, { key: 'adv-body', open: showAdvanced }, showAdvanced ? advancedFields.map(renderField) : null) : null,
  ]
}

function ChannelItem({
  channel,
  provider,
  index,
  total,
  expanded,
  phone,
  cloudAuth,
  readOnly,
  busy,
  probing,
  copiedKey,
  actions,
  onToggleExpand,
  onMove,
  onToggleEnabled,
  onSave,
  onTest,
  onRequestRemove,
  onProbe,
  onCopy,
  Row,
}) {
  const [draft, setDraft] = useState(() => buildInitialDraft(provider, channel.config))
  const [secretDrafts, setSecretDrafts] = useState({})
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState(null)
  const testGen = useRef(0)
  const testStable = useStableBusyWidth(testing)

  const configSig = JSON.stringify(channel.config ?? {})
  useEffect(() => {
    setDraft(buildInitialDraft(provider, channel.config))
  }, [provider?.type, configSig])

  const displayName = channelDisplayName(channel, provider)
  const statusMeta = channelStatusMeta(channel.status)
  const endpointUrl = channel.endpoints?.[0]?.dial?.url || ''
  const scope = channel.endpoints?.[0]?.scope ?? provider?.defaultScope ?? fallbackScopeForType(channel.type)
  const scopeText = scopeLabel(scope)
  const subtitleParts = []
  if (scopeText) subtitleParts.push(scopeText)
  if (endpointUrl) {
    subtitleParts.push(serverHost(endpointUrl))
  } else if (channel.status === 'vault-locked') {
    subtitleParts.push(t('Unlock Secrets vault'))
  } else if (channel.status === 'unavailable') {
    subtitleParts.push(t('Plugin disabled or uninstalled'))
  } else if (channel.error && channel.status !== 'off') {
    subtitleParts.push(phoneErrorText(channel))
  }
  const subtitle = subtitleParts.join(' · ')

  const dirty = provider ? isDraftDirty(provider, channel.config, draft, secretDrafts) : false
  const cloudSignedIn = Boolean(cloudAuth?.signedIn && cloudAuth?.user)
  const showCloudRow = Boolean(actions.openSettings) && (
    channel.type === 'builtin:official-relay'
    || (channel.type === 'builtin:custom-relay' && (cloudSignedIn || channel.usesCloudAuth || channel.authError))
    || channel.usesCloudAuth === true
  )
  const tsProbe = phone.probe?.tailscale
  const tsWarn = Boolean(tsProbe && !tsProbe.running)
  const tsNoHttps = Boolean(
    channel.type === 'builtin:tailscale'
    && draft.useServe !== false
    && tsProbe?.running
    && tsProbe.cliPath !== null
    && Boolean(tsProbe.dnsName)
    && tsProbe.httpsEnabled === false,
  )
  const sshCommands = phone.ssh?.commands ?? DEFAULT_SSH.commands
  const sshCommand = draft.managed === true ? sshCommands.reverseForward : sshCommands.localForward

  const handleFieldChange = (key, value) => {
    testGen.current += 1
    setTesting(false)
    setTestResult(null)
    setDraft((prev) => {
      const next = { ...prev, [key]: value }
      if (
        ((channel.type === 'builtin:tailscale' && key === 'useServe' && value === false)
          || (channel.type === 'builtin:ssh' && key === 'managed' && value === false))
        && String(prev.localPort ?? '').trim() === '0'
      ) {
        next.localPort = '8789'
      }
      return next
    })
  }

  const handleSecretChange = (key, value) => {
    setSecretDrafts(prev => ({ ...prev, [key]: value }))
  }

  const handleSave = (event) => {
    event?.preventDefault()
    if (readOnly || busy || !provider || !dirty) return
    const nextConfig = serializeDraftConfig(provider, draft)
    const nextSecrets = {}
    let hasSecrets = false
    for (const [k, v] of Object.entries(secretDrafts)) {
      if (typeof v === 'string' && v.trim() !== '') {
        nextSecrets[k] = v.trim()
        hasSecrets = true
      }
    }
    testGen.current += 1
    setTestResult(null)
    void Promise.resolve(onSave(channel.id, {
      config: nextConfig,
      ...(hasSecrets ? { secrets: nextSecrets } : {}),
    })).then((ok) => {
      if (ok) setSecretDrafts({})
    })
  }

  const handleTest = () => {
    if (testing || !onTest || channel.status === 'unavailable') return
    testStable.capture()
    const myGen = ++testGen.current
    setTesting(true)
    setTestResult(null)
    const draftConfig = dirty && provider ? serializeDraftConfig(provider, draft) : undefined
    void Promise.resolve(onTest(channel.id, draftConfig))
      .then((res) => {
        if (testGen.current !== myGen) return
        setTestResult(res ?? { ok: false, error: t('Could not reach the Server') })
      })
      .catch((failure) => {
        if (testGen.current !== myGen) return
        setTestResult({ ok: false, error: failure?.message ?? String(failure) })
      })
      .finally(() => {
        if (testGen.current === myGen) setTesting(false)
      })
  }

  const alertError = channel.status === 'vault-locked'
    ? t('Unlock Secrets vault to start this channel')
    : channel.status === 'unavailable'
      ? (channel.error ? hostText(channel.error) : t('The plugin providing this channel is disabled or uninstalled.'))
      : (channel.error && channel.status !== 'off' ? phoneErrorText(channel) : '')

  return h('div', { className: 'bt-phone-ch', 'data-channel-id': channel.id, 'data-channel-status': channel.status },
    h('div', { className: 'bt-set-row bt-phone-ch-row' },
      h('div', { className: 'bt-phone-ch-order' },
        h('button', {
          type: 'button',
          className: 'bt-icon-btn bt-phone-move',
          'aria-label': t('Move {name} up', { name: displayName }),
          title: t('Move up'),
          disabled: index === 0 || busy || readOnly,
          onClick: () => onMove(index, index - 1),
        }, h(ChevronUpIcon)),
        h('button', {
          type: 'button',
          className: 'bt-icon-btn bt-phone-move',
          'aria-label': t('Move {name} down', { name: displayName }),
          title: t('Move down'),
          disabled: index === total - 1 || busy || readOnly,
          onClick: () => onMove(index, index + 1),
        }, h(ChevronDownIcon))),
      h('button', {
        type: 'button',
        className: 'bt-phone-ch-main',
        'aria-expanded': expanded,
        onClick: () => onToggleExpand(channel.id),
      },
      h('span', { className: 'bt-phone-ch-copy' },
        h('span', { className: 'bt-phone-ch-head' },
          h('span', { className: 'bt-phone-ch-title' }, displayName),
          h('span', { className: 'bt-tag bt-phone-status', 'data-tone': statusMeta.tone }, statusMeta.label)),
        subtitle ? h('span', { className: 'bt-set-hint bt-phone-ch-sub' }, subtitle) : null),
      h('span', { className: 'bt-chevron bt-collapse-chevron', 'data-open': expanded || undefined }, h(ChevronDownIcon))),
      h('div', { className: 'bt-phone-ch-end' },
        h(Switch, {
          on: Boolean(channel.enabled),
          label: displayName,
          disabled: busy || readOnly,
          onChange: enabled => onToggleEnabled(channel.id, enabled),
        }))),
    h(Collapse, { open: expanded }, expanded ? h('div', { className: 'bt-phone-ch-detail' },
      alertError ? h('div', { className: 'bt-phone-ch-alert' },
        h(StatusAlert, { error: alertError }),
        channel.status === 'vault-locked' && actions.openSettings ? h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          onClick: () => actions.openSettings('secrets'),
        }, t('Open Secrets')) : null,
        channel.status === 'unavailable' && actions.openSettings ? h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          onClick: () => actions.openSettings('plugins', 'connect'),
        }, t('Open Plugins')) : null) : null,

      // Specialized built-in helper cues
      showCloudRow ? h(Row, {
        label: t('DS Bot'),
        hint: cloudSignedIn
          ? (cloudAuth.user.displayName || cloudAuth.user.email || t('Signed in'))
          : (channel.authError || phone.authRequired ? t('Sign in required for this Relay Server') : t('Not signed in')),
        className: !cloudSignedIn && (channel.authError || phone.authRequired) ? 'bt-phone-warn' : '',
      },
      h('button', {
        type: 'button',
        className: !cloudSignedIn && (channel.authError || phone.authRequired) ? 'bt-send bt-soft-sm' : 'bt-soft bt-soft-sm',
        onClick: () => actions.openSettings('account'),
      }, cloudSignedIn ? t('Manage') : t('Sign in'))) : null,
      channel.type === 'builtin:official-relay'
        ? h(Row, { label: t('Server'), hint: serverHost(endpointUrl || OFFICIAL_RELAY) })
        : null,

      channel.type === 'builtin:tailscale' ? h(Row, {
        label: t('Tailscale'),
        hint: tailscaleHint(phone.probe, probing),
        className: tsWarn ? 'bt-phone-warn' : '',
      },
      h('button', {
        type: 'button',
        className: 'bt-soft bt-soft-sm',
        disabled: probing || !actions.phoneProbe,
        onClick: onProbe,
      }, probing ? t('Checking…') : t('Refresh'))) : null,

      channel.type === 'builtin:ssh' && phone.probe?.ssh?.available === false ? h(Row, {
        label: 'SSH',
        hint: t('OpenSSH not found'),
        className: 'bt-phone-warn',
      },
      h('button', {
        type: 'button',
        className: 'bt-soft bt-soft-sm',
        disabled: probing || !actions.phoneProbe,
        onClick: onProbe,
      }, probing ? t('Checking…') : t('Refresh'))) : null,

      // Declarative provider fields
      provider && provider.fields.length > 0 ? h('form', { className: 'bt-phone-ch-form', onSubmit: handleSave },
        h(ChannelFieldList, {
          provider,
          channel,
          draft,
          secretDrafts,
          disabled: busy || readOnly,
          showAdvanced,
          onToggleAdvanced: () => setShowAdvanced(open => !open),
          onFieldChange: handleFieldChange,
          onSecretChange: handleSecretChange,
          onSubmit: handleSave,
          tsNoHttps,
          Row,
        })) : null,

      // Copyable SSH command cue
      channel.type === 'builtin:ssh' ? h('div', { className: 'bt-set-row bt-phone-cmd' },
        h('code', { className: 'bt-phone-code' }, sshCommand),
        h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          disabled: busy,
          onClick: () => onCopy(`ssh-${channel.id}`, sshCommand),
        }, copiedKey === `ssh-${channel.id}` ? t('Copied') : t('Copy'))) : null,

      endpointUrl && channel.type !== 'builtin:official-relay'
        ? h(Row, { label: t('Endpoint'), hint: endpointUrl })
        : null,

      testResult ? h('div', {
        className: `bt-phone-ch-alert ${testResult.ok ? 'bt-phone-ok' : 'bt-phone-warn'}`,
      }, h(StatusAlert, {
        notice: testResult.ok ? testResultText(testResult) : '',
        error: testResult.ok ? '' : testResultText(testResult),
      })) : null,

      h('div', { className: 'bt-phone-ch-foot' },
        h('div', { className: 'bt-phone-ch-foot-start' },
          onTest ? h('button', {
            ref: testStable.ref,
            style: testStable.style,
            type: 'button',
            className: 'bt-soft bt-soft-sm',
            disabled: testing || channel.status === 'unavailable',
            onClick: handleTest,
          }, testing ? t('Testing…') : t('Test')) : null,
          h('button', {
            type: 'button',
            className: 'bt-soft bt-soft-sm bt-danger-btn',
            disabled: busy || readOnly,
            onClick: () => onRequestRemove(channel),
          }, t('Remove'))),
        h('div', { className: 'bt-phone-ch-foot-end' },
          provider && provider.fields.length > 0 && !readOnly ? h('button', {
            type: 'button',
            className: 'bt-send bt-soft-sm',
            disabled: busy || !dirty,
            onClick: handleSave,
          }, t('Save')) : null))) : null))
}

function AddChannelDraft({ provider, busy, readOnly, onCancel, onSubmit, Row }) {
  const [draft, setDraft] = useState(() => buildInitialDraft(provider, {}))
  const [secretDrafts, setSecretDrafts] = useState({})
  const [showAdvanced, setShowAdvanced] = useState(false)

  useEffect(() => {
    setDraft(buildInitialDraft(provider, {}))
    setSecretDrafts({})
    setShowAdvanced(false)
  }, [provider.type])

  const missingRequired = draftMissingRequired(provider, draft, secretDrafts)

  const submit = (event) => {
    event?.preventDefault()
    if (busy || readOnly || missingRequired) return
    const config = serializeDraftConfig(provider, draft)
    const secrets = {}
    let hasSecrets = false
    for (const [k, v] of Object.entries(secretDrafts)) {
      if (typeof v === 'string' && v.trim() !== '') {
        secrets[k] = v.trim()
        hasSecrets = true
      }
    }
    onSubmit({
      type: provider.type,
      config,
      ...(hasSecrets ? { secrets } : {}),
    })
  }

  return h('form', { className: 'bt-phone-draft', onSubmit: submit },
    h('div', { className: 'bt-phone-draft-head' },
      h('span', { className: 'bt-phone-ch-title' }, translateKnown(provider.name)),
      h('span', { className: 'bt-tag' }, scopeLabel(provider.defaultScope))),
    h('div', { className: 'bt-phone-ch-form' },
      h(ChannelFieldList, {
        provider,
        draft,
        secretDrafts,
        disabled: busy || readOnly,
        showAdvanced,
        onToggleAdvanced: () => setShowAdvanced(open => !open),
        onFieldChange: (k, v) => setDraft(prev => ({ ...prev, [k]: v })),
        onSecretChange: (k, v) => setSecretDrafts(prev => ({ ...prev, [k]: v })),
        onSubmit: submit,
        Row,
      })),
    h('div', { className: 'bt-phone-ch-foot' },
      h('span', null),
      h('div', { className: 'bt-phone-ch-foot-end' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: onCancel }, t('Cancel')),
        h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: busy || readOnly || missingRequired }, t('Add')))))
}

// Settings → Connect → Phone: ordered multi-channel connections, declarative config, and pairing.
export function PhonePage({ roster, actions, Section = SettingSection, Row = SettingRow }) {
  const readOnly = Boolean(roster?.readOnly)
  const phone = roster?.phone ?? OFF
  const cloudAuth = roster?.cloudAuth ?? null
  const channels = useMemo(() => (Array.isArray(phone.channels) ? phone.channels : []), [phone.channels])
  const availableProviders = useMemo(
    () => (Array.isArray(phone.availableProviders) ? phone.availableProviders : []),
    [phone.availableProviders],
  )
  const providerMap = useMemo(
    () => new Map(availableProviders.map(p => [p.type, p])),
    [availableProviders],
  )

  const [expandedId, setExpandedId] = useState(null)
  const [draftProvider, setDraftProvider] = useState(null)
  const [removeTarget, setRemoveTarget] = useState(null)
  const [shownRemove, removeLeaving] = useLinger(removeTarget, 160)
  const [wantPair, setWantPair] = useState(false)
  const wantPairRef = useRef(false)
  const [busy, setBusy] = useState(false)
  const [probing, setProbing] = useState(false)
  const [error, setError] = useState(null)
  const [copiedKey, setCopiedKey] = useState(null)
  const copyTimer = useRef(null)
  const probedOnce = useRef(false)
  const prevState = useRef({ on: phone.on, status: phone.status, error: phone.error })
  const [, tick] = useState(0)
  const addMenu = useAnchoredMenu(260, 'left')

  useEffect(() => () => clearTimeout(copyTimer.current), [])
  useEffect(() => {
    setCopiedKey(null)
    clearTimeout(copyTimer.current)
    if (!phone.pairing) return undefined
    const timer = setInterval(() => tick(count => count + 1), 15_000)
    return () => clearInterval(timer)
  }, [phone.pairing])

  useEffect(() => {
    if (expandedId !== null && !channels.some(ch => ch.id === expandedId)) {
      setExpandedId(null)
    }
  }, [expandedId, channels])

  const triggerProbe = () => {
    if (!actions.phoneProbe || probing) return
    setProbing(true)
    setError(null)
    void Promise.resolve(actions.phoneProbe())
      .catch((failure) => { setError(failure?.message ?? String(failure)) })
      .finally(() => setProbing(false))
  }

  const hasProbeChannel = useMemo(
    () => channels.some(ch => ch.enabled && (ch.type === 'builtin:tailscale' || ch.type === 'builtin:ssh')),
    [channels],
  )
  useEffect(() => {
    if (hasProbeChannel && !phone.probe && !probedOnce.current && actions.phoneProbe) {
      probedOnce.current = true
      triggerProbe()
    }
  }, [hasProbeChannel, phone.probe])

  const run = (task) => {
    setBusy(true)
    setError(null)
    return Promise.resolve(task)
      .then(() => true, (failure) => { setError(failure?.message ?? String(failure)); return false })
      .finally(() => setBusy(false))
  }

  // One-click pairing: turning on phone access from the Pair button starts pairing as soon as online.
  // Only cancel pending intent on fresh transitions (not stale pre-click error/offline state);
  // clear wantPairRef synchronously so React StrictMode double-effects never invoke phonePair twice.
  useEffect(() => {
    const prev = prevState.current
    prevState.current = { on: phone.on, status: phone.status, error: phone.error }
    if (!wantPair || !wantPairRef.current) return
    if (phone.pairing) { wantPairRef.current = false; setWantPair(false); return }
    const newlyFailed = Boolean(phone.error) && phone.error !== prev.error
    const newlyOffline = phone.status === 'offline' && prev.status !== 'offline'
    const turnedOff = !phone.on && prev.on
    if (newlyFailed || newlyOffline || turnedOff) { wantPairRef.current = false; setWantPair(false); return }
    if (phone.on && phone.status === 'online') {
      wantPairRef.current = false
      setWantPair(false)
      void run(actions.phonePair())
    }
  }, [wantPair, phone.on, phone.status, phone.pairing, phone.error])

  const reorderChannel = (fromIndex, toIndex) => {
    if (readOnly || busy || !actions.phoneChannelReorder) return
    if (toIndex < 0 || toIndex >= channels.length || fromIndex === toIndex) return
    const nextIds = channels.map(ch => ch.id)
    const [moved] = nextIds.splice(fromIndex, 1)
    nextIds.splice(toIndex, 0, moved)
    void run(actions.phoneChannelReorder(nextIds))
  }

  const toggleChannelEnabled = (id, enabled) => {
    if (readOnly || busy || !actions.phoneChannelUpdate) return
    void run(actions.phoneChannelUpdate(id, { enabled }))
  }

  const saveChannel = (id, patch) => {
    if (readOnly || busy || !actions.phoneChannelUpdate) return Promise.resolve(false)
    return run(actions.phoneChannelUpdate(id, patch))
  }

  const testChannel = actions.phoneChannelTest
    ? ((id, draft) => actions.phoneChannelTest(draft !== undefined ? { id, config: draft } : id))
    : (actions.phoneTest ? ((_id, draft) => actions.phoneTest(draft?.server)) : null)

  const confirmRemoveChannel = () => {
    if (readOnly || busy || !removeTarget || !actions.phoneChannelRemove) return
    const targetId = removeTarget.id
    void run(actions.phoneChannelRemove(targetId)).then((ok) => {
      setRemoveTarget(null)
      if (ok && expandedId === targetId) setExpandedId(null)
    })
  }

  const addableProviders = useMemo(() => {
    const existingTypes = new Set(channels.map(ch => ch.type))
    const list = availableProviders.filter(p => p.multiInstance === true || !existingTypes.has(p.type))
    return [...list.filter(p => p.builtin !== false), ...list.filter(p => p.builtin === false)]
  }, [availableProviders, channels])

  const pickProviderToAdd = (provider) => {
    addMenu.close()
    if (readOnly || busy || !actions.phoneChannelAdd) return
    if (providerNeedsSetup(provider)) {
      setDraftProvider(provider)
      return
    }
    const existingIds = new Set(channels.map(ch => ch.id))
    void run(Promise.resolve(actions.phoneChannelAdd({ type: provider.type })).then((res) => {
      const added = res?.channels?.find(ch => !existingIds.has(ch.id))
      if (added) setExpandedId(added.id)
    }))
  }

  const submitAddDraft = (payload) => {
    if (readOnly || busy || !actions.phoneChannelAdd) return
    const existingIds = new Set(channels.map(ch => ch.id))
    void run(Promise.resolve(actions.phoneChannelAdd(payload)).then((res) => {
      setDraftProvider(null)
      const added = res?.channels?.find(ch => !existingIds.has(ch.id))
      if (added) setExpandedId(added.id)
    }))
  }

  const startPair = () => {
    if (readOnly || busy) return
    if (phone.on && phone.status === 'online') {
      void run(actions.phonePair())
      return
    }
    if (phone.on && phone.status === 'offline') return
    wantPairRef.current = true
    setWantPair(true)
    if (!phone.on) {
      void run(actions.phoneSet({ on: true })).then((ok) => {
        if (!ok) { wantPairRef.current = false; setWantPair(false) }
      })
    }
  }

  const copyText = (key, text) => {
    const task = navigator.clipboard?.writeText(text)
    if (task === undefined) {
      setError(t('Clipboard is not available'))
      return
    }
    void run(task.then(() => {
      setCopiedKey(key)
      clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => setCopiedKey(null), 2_000)
    }))
  }

  const online = phone.on && phone.status === 'online'
  const onlineChannels = useMemo(
    () => channels.filter(ch => ch.status === 'online' && Array.isArray(ch.endpoints) && ch.endpoints.length > 0),
    [channels],
  )
  const hasAnyOnlineEndpoint = onlineChannels.length > 0 || (channels.length === 0 && Boolean(phone.server))

  let primaryUrl = ''
  if (phone.pairing?.uri) {
    try { primaryUrl = new URL(phone.pairing.uri).searchParams.get('server') ?? '' } catch { /* v2 or non-url */ }
  }
  if (!primaryUrl) primaryUrl = onlineChannels[0]?.endpoints?.[0]?.dial?.url || phone.server || ''
  const onlineEndpointUrls = new Set()
  for (const ch of onlineChannels) {
    for (const ep of ch.endpoints) {
      if (ep?.dial?.url) onlineEndpointUrls.add(ep.dial.url)
    }
  }
  const backupCount = primaryUrl
    ? Math.max(0, onlineEndpointUrls.size - (onlineEndpointUrls.has(primaryUrl) ? 1 : 0))
    : Math.max(0, onlineChannels.length - 1)
  const pairingEndpointLine = primaryUrl
    ? (backupCount === 1
      ? t('{primary} · +1 backup', { primary: serverHost(primaryUrl) })
      : backupCount > 1
        ? t('{primary} · +{count} backups', { primary: serverHost(primaryUrl), count: backupCount })
        : serverHost(primaryUrl))
    : ''

  // Only show Web Remote browser link when `phone.pairing.browserUri` is present
  // (emitted exclusively by the host when an online `supportsWebRemote: true` channel exists).
  let browserUrl = null
  if (phone.pairing?.browserUri) {
    let browserServer = ''
    try { browserServer = new URL(phone.pairing.browserUri).searchParams.get('server') ?? '' } catch { /* ignore */ }
    if (!browserServer) {
      const webCh = onlineChannels.find(ch => ch.supportsWebRemote === true)
      browserServer = webCh?.endpoints?.[0]?.dial?.url || (phone.webSupported !== false ? (phone.server || '') : '')
    }
    if (browserServer) {
      try { browserUrl = browserPairingUrl(browserServer, phone.pairing.browserUri) } catch { /* malformed URL */ }
    }
  }

  const tsChannel = channels.find(ch => ch.enabled && ch.type === 'builtin:tailscale')
  const tsProbe = phone.probe?.tailscale
  const tsNoHttps = Boolean(
    tsChannel
    && tsChannel.config?.useServe !== false
    && tsProbe?.running
    && tsProbe.cliPath !== null
    && Boolean(tsProbe.dnsName)
    && tsProbe.httpsEnabled === false,
  )
  const sshChannel = channels.find(ch => ch.enabled && ch.type === 'builtin:ssh')
  const sshNeedsPublicUrl = Boolean(
    sshChannel
    && sshChannel.config?.managed === true
    && (sshChannel.config?.remoteBind ?? '127.0.0.1') === '127.0.0.1'
    && !sshChannel.config?.publicUrl
    && !hasAnyOnlineEndpoint,
  )
  const qrHint = sshNeedsPublicUrl
    ? t('Set a wss:// Public address first')
    : tsNoHttps && !online
      ? t('Enable HTTPS Certificates in Tailscale Admin DNS, then click Refresh, or turn off Tailscale HTTPS')
      : null

  const channelById = useMemo(() => new Map(channels.map(ch => [ch.id, ch])), [channels])
  const shownRemoveName = shownRemove ? channelDisplayName(shownRemove, providerMap.get(shownRemove.type)) : ''
  const shownRemoveHasSecrets = Boolean(
    shownRemove && Object.values(shownRemove.secretStatus ?? {}).some(state => state === 'set' || state === 'vault-locked'),
  )

  return h('div', { className: 'bt-phone' },
    h(Section, { title: t('Connection') },
      h(Row, {
        label: t('Phone access'),
        settingId: 'phone-access',
        hint: globalStatusText(phone),
        className: phone.error || phone.status === 'offline' ? 'bt-phone-warn' : '',
      },
      h(Switch, {
        on: Boolean(phone.on),
        label: t('Phone access'),
        disabled: busy || readOnly,
        onChange: (on) => {
          if (readOnly) return
          if (!on) { wantPairRef.current = false; setWantPair(false) }
          void run(actions.phoneSet({ on }))
        },
      }))),

    h(Section, { title: t('Channels'), tour: 'phone-server', settingId: 'phone-mode' },
      channels.length === 0
        ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No channels configured')))
        : channels.map((channel, index) => h(ChannelItem, {
            key: channel.id,
            channel,
            provider: providerMap.get(channel.type),
            index,
            total: channels.length,
            expanded: expandedId === channel.id,
            phone,
            cloudAuth,
            readOnly,
            busy,
            probing,
            copiedKey,
            actions,
            onToggleExpand: id => setExpandedId(cur => (cur === id ? null : id)),
            onMove: reorderChannel,
            onToggleEnabled: toggleChannelEnabled,
            onSave: saveChannel,
            onTest: testChannel,
            onRequestRemove: ch => setRemoveTarget(ch),
            onProbe: triggerProbe,
            onCopy: copyText,
            Row,
          })),
      draftProvider ? h(AddChannelDraft, {
        provider: draftProvider,
        busy,
        readOnly,
        onCancel: () => setDraftProvider(null),
        onSubmit: submitAddDraft,
        Row,
      }) : null,
      h('div', { className: 'bt-set-row bt-phone-add-row' },
        h('button', {
          ref: addMenu.button,
          type: 'button',
          className: 'bt-soft bt-soft-sm bt-with-icon',
          'aria-haspopup': 'menu',
          'aria-expanded': addMenu.isOpen,
          disabled: busy || readOnly || (addableProviders.length === 0 && !actions.openSettings),
          onClick: () => (addMenu.isOpen ? addMenu.close() : addMenu.open()),
        }, h(PlusIcon), t('Add channel')),
        h(PopoverMenu, {
          menuRef: addMenu.menu,
          place: addMenu.shownPlace,
          leaving: addMenu.leaving,
          label: t('Add channel'),
        },
        addableProviders.map(provider => h('button', {
          key: provider.type,
          type: 'button',
          role: 'menuitem',
          onClick: () => pickProviderToAdd(provider),
        },
        h('span', { className: 'bt-menu-label' }, translateKnown(provider.name)),
        h('span', { className: 'bt-menu-hint' }, scopeLabel(provider.defaultScope)))),
        addableProviders.length > 0 && actions.openSettings
          ? h('div', { className: 'bt-menu-sep', role: 'separator' })
          : null,
        actions.openSettings ? h('button', {
          type: 'button',
          role: 'menuitem',
          onClick: () => {
            addMenu.close()
            actions.openSettings('plugins', 'connect')
          },
        }, h('span', { className: 'bt-menu-label' }, t('Browse channel plugins…'))) : null))),

    error ? h(StatusAlert, { error: hostText(error), className: 'bt-phone-error' }) : null,

    h(Section, { title: t('Pair a phone'), tour: 'phone-pair', settingId: 'phone-pair' }, phone.pairing
      ? h('div', { className: 'bt-phone-pair' },
        h(QrCode, { text: phone.pairing.uri }),
        h('div', { className: 'bt-phone-pair-copy' },
          h('span', null, t('Scan this code with the DS Bot app on your phone.')),
          h('span', { className: 'bt-set-hint' }, t('The code works once. It stops working in {count} min.', { count: minutesLeft(phone.pairing.expiresAt) })),
          pairingEndpointLine ? h('span', { className: 'bt-set-hint bt-phone-via' }, pairingEndpointLine) : null,
          browserUrl !== null
            ? h('div', { className: 'bt-phone-pair-actions' },
              h('a', { className: 'bt-soft bt-soft-sm', href: browserUrl, target: '_blank', rel: 'noopener noreferrer' }, t('Open in a browser')),
              h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => copyText('browser', browserUrl) }, copiedKey === 'browser' ? t('Copied') : t('Copy browser link')))
            : null,
          browserUrl !== null ? h('span', { className: 'bt-set-hint' }, t('The browser runs the page the Server sends. Only use a Server you trust.')) : null,
          h('div', null, h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || readOnly, onClick: () => void run(actions.phonePairCancel()) }, t('Cancel')))))
      : h(Row, {
        key: 'qr',
        label: t('Show QR code'),
        hint: qrHint,
        className: qrHint ? 'bt-phone-warn' : '',
      },
        wantPair
          ? [
              h('span', { key: 'wait', className: 'bt-set-hint' }, t('Waiting for connection…')),
              h('button', { key: 'cancel', type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { wantPairRef.current = false; setWantPair(false) } }, t('Cancel')),
            ]
          : h('button', {
            type: 'button',
            className: 'bt-send bt-soft-sm',
            disabled: busy || readOnly || (phone.on && phone.status === 'offline') || (online && !hasAnyOnlineEndpoint),
            onClick: startPair,
          }, online ? t('Show QR code') : phone.on ? t('Connecting…') : t('Turn on & pair'))),
      h(Row, { key: 'app', label: t('Android beta') },
        h('a', { className: 'bt-soft bt-soft-sm', href: APP_DOWNLOAD, target: '_blank', rel: 'noopener noreferrer' }, t('Download')))),

    h(Section, { title: t('Paired devices'), settingId: 'phone-devices' }, (phone.phones ?? []).length === 0
      ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No phones yet')))
      : phone.phones.map((entry) => {
          const baseName = entry.kind === 'browser' ? t('Web browser') : entry.name || t('Phone')
          const activeCh = entry.connected && entry.channelId ? channelById.get(entry.channelId) : null
          const activeChannelLabel = activeCh
            ? channelDisplayName(activeCh, providerMap.get(activeCh.type))
            : (entry.connected && entry.channelId ? entry.channelId : null)
          const deviceLabel = activeChannelLabel
            ? h('span', { className: 'bt-phone-device-label' },
                h('span', null, baseName),
                h('span', { className: 'bt-tag', 'data-tone': 'ok' }, activeChannelLabel))
            : baseName
          return h(Row, {
            key: entry.id,
            label: deviceLabel,
            hint: entry.connected ? t('Connected') : t('Paired on {date}', { date: new Date(entry.pairedAt).toLocaleDateString(dateLocale(), { dateStyle: 'medium' }) }),
          }, h('button', {
            type: 'button',
            className: 'bt-soft bt-soft-sm',
            disabled: busy || readOnly,
            onClick: () => { if (!readOnly) void run(actions.phoneRemove(entry.id)) },
          }, t('Remove')))
        })),

    h(Dialog, {
      open: Boolean(removeTarget),
      leaving: removeLeaving,
      variant: 'confirm',
      portal: true,
      title: t('Remove {name}?', { name: shownRemoveName }),
      onClose: () => { if (!busy) setRemoveTarget(null) },
      footer: [
        h('button', { key: 'cancel', type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => setRemoveTarget(null) }, t('Cancel')),
        h('button', { key: 'remove', type: 'button', className: 'bt-soft bt-soft-sm bt-danger-btn', disabled: busy || readOnly, onClick: confirmRemoveChannel }, t('Remove')),
      ],
    }, h('p', { className: 'bt-phone-confirm-copy' }, shownRemoveHasSecrets
      ? t('This removes the channel configuration and deletes its stored secrets from the Secrets vault.')
      : t('Remove this connection channel from this computer?'))))
}
